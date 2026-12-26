// Small, offline, read-only bridge for an LLM chart review. No model or API required.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
// Reuse the same event partition and written-key transposition as the app.
const {barChordEvents, transposeChordText} = vm.runInNewContext(
  ['state.js', 'chord-events.js', 'transpose.js'].map(file =>
    fs.readFileSync(path.join(__dirname, '../../src/renderer', file), 'utf8')).join('\n') +
    '\n({barChordEvents, transposeChordText});',
  {createStudyState:()=>({}), document:{getElementById:()=>null,querySelectorAll:()=>[]}}
);
const pick = (obj, keys) => Object.fromEntries(keys.filter(key => obj?.[key] !== undefined).map(key => [key, obj[key]]));
const list = value => Array.isArray(value) ? value : [];
const evidence = obj => ({
  ...pick(obj?.evidence, ['source']),
  notes: list(obj?.evidence?.detected_notes).map(note => pick(note,['note','strength'])),
  pitches: list(obj?.evidence?.detected_pitches).slice(0,12).map(note => pick(note,['midi','note','strength'])),
  bass: pick(obj?.bass_reference, ['note','midi','confidence','method','source'])
});
// This deliberately limited vocabulary mirrors the named strict chart-export
// formulas (backend/chordpilot_export_symbols.py), not the permissive detector
// parser. Unrecognized but musically reasonable names belong in prose review.
const supportedQualities = new Set([
  '', 'm', '7', 'maj7', 'm7', 'dim', 'aug', 'sus2', 'sus4', '6', 'm6', 'm7b5',
  'add9', 'madd9', '9', 'm9', 'maj9', '11', 'm11', '13', 'maj13', '7#9',
  '7sus4', '9sus4', '6/9', 'm6/9', 'dim7', 'mmaj7', 'mmaj9', '7b5', '7#5',
  '7b9', '7#11', '7b13', 'maj7#11', '9#11', '13#11', '13b9', '7b9#11', '7#9#11'
]);
const majorAliases = new Map(Object.entries({
  M:'', M6:'6', 'M6/9':'6/9', M69:'6/9', M6add9:'6/9', Madd9:'add9',
  M7:'maj7', M9:'maj9', M13:'maj13', 'M7#11':'maj7#11'
}));
const qualityAliases = new Map(Object.entries({
  maj:'',major:'',sus:'sus4','69':'6/9',m69:'m6/9', '6add9':'6/9',m6add9:'m6/9',
  dom7:'7',dominant7:'7',ma7:'maj7',o:'dim',o7:'dim7','°':'dim','°7':'dim7',
  'ø':'m7b5','ø7':'m7b5','+':'aug','7+5':'7#5','7(sus4)':'7sus4',
  '9(sus4)':'9sus4','m(maj7)':'mmaj7','m(maj9)':'mmaj9'
}));
function supportedChordText(symbol) {
  if(typeof symbol!=='string'||symbol.length>64||symbol!==symbol.trim()||/\s/u.test(symbol)) return false;
  if(symbol==='N.C.') return true;
  const match=symbol.replaceAll('♭','b').replaceAll('♯','#').replaceAll('Δ','maj').replace(/[−–]/g,'-')
    .match(/^([A-G][#b]?)(.*?)(?:\/([A-G][#b]?))?$/u);
  if(!match) return false;
  let suffix=match[2].replace(/\(([#b+]\d+)\)$/,'$1')
    .replace(/^(?:minor|min|mi|-)(?=$|\d|add|maj|M|\()/i,'m');
  if(suffix.startsWith('M')&&!/^M(?:aj|a7)/i.test(suffix)) {
    if(!majorAliases.has(suffix)) return false;
    suffix=majorAliases.get(suffix);
  } else {
    suffix=({mM7:'mmaj7',mM9:'mmaj9'})[suffix] ?? suffix.toLowerCase();
  }
  return supportedQualities.has(qualityAliases.get(suffix) ?? suffix);
}

const numericInterval = event => Number.isFinite(event?.start) && Number.isFinite(event?.end) &&
  event.end > event.start && typeof event.chord==='string' && Boolean(event.chord.trim());
function reviewLocks(chart,bar,end,events,stored,allowRoundedEnd) {
  const review=bar.transcription_review?.chords;
  let detected=null, captureInvalid=false;
  if(review?.detected!==undefined) {
    const bounds=review.capture_bounds ?? [review.detected?.[0]?.start,review.detected?.at?.(-1)?.end];
    const offset=review.capture_offset ?? 0, writtenOffset=chart.key_offset ?? 0;
    const valid=Array.isArray(review.detected)&&review.detected.length&&review.detected.every(numericInterval)&&
      Array.isArray(bounds)&&bounds.length===2&&bounds[0]===bar.start&&bounds[1]===end&&
      Number.isInteger(offset)&&Number.isInteger(writtenOffset)&&
      barChordEvents({start:bar.start,chord_events:review.detected},end,{readOnly:true,allowRoundedEnd})===review.detected;
    if(valid) detected=review.detected.map(event=>({...event,chord:transposeChordText(event.chord,writtenOffset-offset)}));
    else captureInvalid=true;
  }
  // Current app verification is a whole-bar snapshot. If it remains after
  // editing, a stale/invalid receipt is not consent to revisit a reviewed span.
  let verified=null, verificationInvalid=false;
  if(review?.verified!=null) {
    try { verified=JSON.parse(review.verified.events); } catch (_) { /* invalid receipt */ }
    if(!Array.isArray(verified)||!verified.length||!verified.every(numericInterval)||
      !verified.some(old=>old.start<end&&old.end>bar.start)) verificationInvalid=true;
  }
  return events.map(event=>{
    const locks=[];
    if(!stored||!numericInterval(event)) locks.push('legacy-or-invalid-event');
    if(event.manual) locks.push('manual');
    if(event.evidence_stale) locks.push('stale-evidence');
    if(verificationInvalid || captureInvalid) locks.push('unresolved-review-receipt');
    if(verified&&!verificationInvalid&&verified.some(old=>old.start<event.end&&old.end>event.start)) locks.push('reviewed-span');
    if(detected) {
      const original=detected.find(old=>old.start===event.start&&old.end===event.end);
      if(!original||original.chord!==event.chord||original.manual||original.evidence_stale) locks.push('changed-or-protected-capture');
    }
    return locks;
  });
}

function createReviewPacket(bytes) {
  const session = JSON.parse(bytes.toString('utf8'));
  const chart = session.chart;
  if (session.app !== 'ChordPilot' || session.version !== 1 || !Array.isArray(chart?.bars) ||
      !chart.bars.length || !Number.isFinite(chart.duration) || chart.duration <= 0)
    throw new Error('Expected a ChordPilot v1 saved session containing a chart.');
  const bars = chart.bars.map((bar, bar_index) => {
    const end = chart.bars[bar_index+1]?.start ?? chart.duration;
    if (!Number.isFinite(bar?.start) || bar.start < 0 || !Number.isFinite(end) ||
        end <= bar.start || end > chart.duration)
      throw new Error('Invalid source-clock bar bounds at index '+bar_index);
    const events = barChordEvents(bar,end,{readOnly:true,allowRoundedEnd:bar_index===chart.bars.length-1});
    const stored = events === bar.chord_events;
    const locks = reviewLocks(chart,bar,end,events,stored,bar_index===chart.bars.length-1);
    return {bar_index, ...pick(bar,['number','section','start','time_signature','repeat_start','repeat_end']), end,
      timing:pick(bar.timing_evidence,['beats','confidence','inferred','meter_estimate']),
      bass_events:list(bar.bass_events).map(note=>pick(note,['start','end','midi','attack_start','confidence'])),
      events:Array.from(events,(event,event_index)=>({
        event_index,...pick(event,['start','end','chord','confidence','chord_confidence','manual','evidence_stale']),
        proposal_allowed:locks[event_index].length===0,
        proposal_locks:Array.from(locks[event_index]),
        evidence:event.evidence_stale ? undefined : evidence(event),
        alternatives:event.evidence_stale ? [] : list(event.alternatives).slice(0,4).map(a=>pick(a,['chord','score'])),
      }))};
  });
  const engine = chart.analysis_engine || {};
  // Only known engine identifiers enter the portable packet. Configuration
  // paths and arbitrary upstream diagnostics are not evidence.
  const allowed = {
    chord_engine:['classic','sheetsage2-refined','chordformer','chordmini'],
    bass_engine:['classic','dettato','classic (source-time fragments reprojected onto model grid)','classic bass omitted: source-time fragment identity unavailable'],
    drum_engine:['classic','dettato'],
    melody_engine:['classic','dettato','sheetsage2-refined'],
    lyrics_engine:['whisper','faster-whisper','moss-music-8b']
  };
  const engine_provenance = Object.fromEntries(Object.entries(allowed)
    .filter(([slot,values])=>values.includes(engine[slot])).map(([slot])=>[slot,engine[slot]]));
  const estimated=engine.rhythm_engine==='sheetsage2 estimated clock';
  const rhythm=estimated?engine.rhythm_engine:
    ['onset','beat_this','beat_this_steady'].includes(engine.options?.rhythm_engine)?engine.options.rhythm_engine:'unspecified';
  const clock=engine.sheetsage_clock;
  const sheetsage_clock=estimated && Number.isFinite(clock?.model_end) && clock.model_end>0 &&
    Number.isFinite(clock?.recording_end) && clock.recording_end>0
    ? {model_end:clock.model_end,recording_end:clock.recording_end} : undefined;
  return { schema:'chordpilot.ai-review.v1', session_sha256:createHash('sha256').update(bytes).digest('hex'),
    clock:'Original source seconds. Labels are in written key; note evidence is in concert pitch. Detector scores are not human labels.',
    ...pick(chart,['title','duration','key','native_key','detected_key','key_offset','tempo','time_signature','beat_times','downbeat_times']),
    rhythm_engine:rhythm, engine_provenance, grid_status:estimated?'Estimated SheetSage score clock; source alignment not verified.':'Detected or saved grid; not independent human timing truth.',
    ...(sheetsage_clock ? {sheetsage_clock} : {}),
    bars };
}
function checkProposal(packet, proposal) {
  if(proposal?.schema !== 'chordpilot.ai-proposal.v1' || proposal.session_sha256 !== packet.session_sha256 ||
    !Array.isArray(proposal.suggestions)) throw new Error('Wrong proposal schema or stale session digest.');
  const seen = new Set();
  const suggestions = proposal.suggestions.map(s=>{
    if(!Number.isInteger(s?.bar_index)||!Number.isInteger(s?.event_index)) throw new Error('Invalid event index.');
    const event=packet.bars[s.bar_index]?.events[s.event_index];
    const id=s.bar_index+':'+s.event_index;
    if(!event?.proposal_allowed || seen.has(id)||s.start!==event.start||s.end!==event.end||s.from!==event.chord)
      throw new Error('Stale, duplicate or protected event: '+id);
    if(!supportedChordText(s.to)||s.to===s.from||
       typeof s.reason!=='string'||!s.reason.trim()||s.reason.length>1000)
      throw new Error('Invalid proposed chord text or reason: '+id);
    seen.add(id);
    return pick(s,['bar_index','event_index','start','end','from','to','reason']);
  });
  return {schema:'chordpilot.ai-proposal-check.v1',session_sha256:packet.session_sha256,
    status:'advisory-only; valid target binding, NOT musical verification',suggestions};
}
if(require.main===module){
  try{
    const [file, proposal,...extra]=process.argv.slice(2);
    if(!file||extra.length) throw new Error('Usage: node scripts/experimental/ai-chart-review.cjs SESSION.json [PROPOSAL.json]');
    const packet=createReviewPacket(fs.readFileSync(file));
    const output=proposal?checkProposal(packet,JSON.parse(fs.readFileSync(proposal,'utf8'))):packet;
    console.log(JSON.stringify(output));
  }catch(error){console.error(error.message);process.exitCode=1;}
}
module.exports={createReviewPacket,checkProposal,supportedChordText};
