// Reviews belong to a particular recording, bar and set of predictions. Model
// outputs stay available when a performer corrects an interpretation.
function transcriptionRawEvents(chart,bar,end,kind) {
  if(kind==='melody')return (chart.melody?.events||[]).filter(note=>note.end>bar.start&&note.start<end).map(note=>({...note,
    source_start:note.start,source_end:note.end,attack_start:note.start,start:Math.max(bar.start,note.start),end:Math.min(end,note.end),
    continuesFromPrevious:note.start<bar.start,continuesToNext:note.end>end}));
  if(kind==='drums') return (chart.drums?.events || []).filter(hit=>hit.time>=bar.start && hit.time<end);
  if(kind==='bass') {
    const local=bar.bass_events || [];
    if(!Number.isFinite(end)||!(end>bar.start))return local;
    // Imported bass events may store an entire sustain in its attack bar.
    // The review editor and basis need the same intersection as the score.
    // Leave ordinary detector rounding at the barline alone.
    const clip=note=>({...note,start:Math.max(note.start,bar.start),end:Math.min(note.end,end),
      attack_start:Number.isFinite(note.attack_start)?note.attack_start:note.start});
    const own=local.flatMap(note=>{
      if(!note||!Number.isFinite(note.start)||!Number.isFinite(note.end))return [note];
      if(note.end<=bar.start||note.start>=end)return [];
      return [note.start<bar.start-.001||note.end>end+.001?clip(note):note];
    });
    const incoming=(chart.bars||[]).filter(owner=>owner!==bar).flatMap(owner=>(owner.bass_events||[])
      .filter(note=>note&&Number.isFinite(note.start)&&Number.isFinite(note.end)
        &&Math.min(note.end,end)-Math.max(note.start,bar.start)>.001).map(clip));
    // Bar split/duplicate temporarily retains a cloned old owner while its
    // boundaries and review basis are being rebuilt. An identical clipped
    // fragment is the same source span, not a second incoming note.
    const sameSpan=(a,b)=>a&&b&&a.start===b.start&&a.end===b.end&&a.midi===b.midi&&
      (a.attack_start??a.start)===(b.attack_start??b.start);
    const unique=incoming.filter(note=>!own.some(row=>sameSpan(row,note)));
    return unique.length ? [...own,...unique].sort((a,b)=>a.start-b.start||a.end-b.end) : own;
  }
  if (bar.chord_events?.length) return bar.chord_events;
  const event = {start:bar.start,end,chord:bar.chord || 'N.C.'};
  for (const field of ['confidence','chord_confidence','pitch_confidence','alternatives','evidence','bass_reference','debug','evidence_stale','evidence_history','manual']) {
    if (bar[field] !== undefined) event[field] = bar[field];
  }
  return [event];
}

function transcriptionBasis(chart,bar,end,kind) {
  const fields=kind==='melody'?['start','end','midi','pitch_midi','source_start','source_end']:kind==='drums' ? ['time','instrument','score'] : kind==='bass'
    ? ['start','end','midi','confidence','frequency_hz','attack_start'] : ['start','end','chord','confidence','evidence_stale'];
  const modelTrack=fullMixTranscriptionTrack(chart,kind);
  return JSON.stringify([chart.source_path,bar.start,end,(chart.beat_times || []).filter(t=>t>=bar.start && t<=end),
    ['drums','melody'].includes(kind) ? [chart[kind]?.model,chart[kind]?.fingerprint] : chart.analysis_engine?.options,
    transcriptionRawEvents(chart,bar,end,kind).map(event=>fields.map(field=>event[field])),
    // Classic review basis is unchanged. Full-mix model reviews additionally
    // bind the receipt even when a replacement happens to emit identical notes.
    ...(modelTrack ? [[modelTrack.model || modelTrack.engine,modelTrack.source,
      typeof modelTrack.source_content_sha256==='string' ? modelTrack.source_content_sha256.toLowerCase() : null]] : [])]);
}

function effectiveTranscriptionEvents(chart,bar,end,kind,bassPhraseBar) {
  const entry=bar.transcription_review?.[kind];
  const valid=kind!=='chords' && entry?.events && entry.basis===transcriptionBasis(chart,bar,end,kind);
  const source=valid ? entry.events : transcriptionRawEvents(chart,bar,end,kind);
  const result=JSON.parse(JSON.stringify(source));
  if(!valid || kind!=='bass' || !Number.isInteger(bassPhraseBar))return result;
  // Keep the raw review editor untouched. Both exported MIDI and the displayed
  // phrase must resolve the same original attack and the same edited edges.
  const raw=transcriptionRawEvents(chart,bar,end,'bass'),nextBar=chart.bars[bassPhraseBar+1];
  const next=nextBar?transcriptionRawEvents(chart,nextBar,chart.bars[bassPhraseBar+2]?.start??chart.duration,'bass'):[];
  for(const note of result) {
    if(note.end===end && (note.attack_start ?? note.start)===note.start) {
      const matches=raw.filter(source=>source?.midi===note.midi && source.end===end && Number.isFinite(source.attack_start) &&
        next.some(tail=>tail?.midi===note.midi && tail.start===end && tail.attack_start===source.attack_start));
      if(matches.length===1 && !result.some(other=>other!==note && other.midi===note.midi &&
        other.start<end && other.end>Math.max(bar.start,matches[0].start)))note.attack_start=matches[0].attack_start;
    }
    const originals=raw.filter(source=>source?.midi===note.midi &&
      (source.attack_start ?? source.start)===(note.attack_start ?? note.start));
    if(!originals.some(source=>source.start===note.start))note.reviewed_start=true;
    if(!originals.some(source=>source.end===note.end))note.reviewed_end=true;
  }
  return result;
}

function captureDetectedChords(bar,end,offset=0) {
  const review=bar.transcription_review ||= {};
  const entry=review.chords ||= {};
  if(!entry.detected) {
    entry.detected=JSON.parse(JSON.stringify(transcriptionRawEvents({},bar,end,'chords')));
    entry.capture_offset=offset;
    entry.capture_bounds=[bar.start,end];
  }
}

function setTranscriptionCorrection(chart,bar,end,kind,events) {
  const clean=events.map(event=>kind==='drums' ? {time:Number(event.time),instrument:event.instrument,manual:true}
    : ['bass','melody'].includes(kind) ? {start:Number(event.start),end:Number(event.end),midi:typeof event.midi==='number'||typeof event.midi==='string'&&event.midi.trim()?Number(event.midi):NaN,attack_start:Number(event.start),manual:true}
      : {start:Number(event.start),end:Number(event.end),chord:String(event.chord || '').trim(),manual:true,evidence_stale:true});
  // Different voices can share a clipped start at a barline. Match by pitch
  // too, or saving one voice can split a different sustained note in MIDI.
  const polyphonic=kind==='bass' || (kind==='melody' && chart.melody?.model==='dettato');
  const original=['bass','melody'].includes(kind) ? effectiveTranscriptionEvents(chart,bar,end,kind) : null;
  if(original)clean.forEach((note,index)=>{
    const matches=original.filter(item=>item.start===note.start && (!polyphonic||item.midi===note.midi));
    // A release edit can make two clipped tails indistinguishable. Resolve
    // the retained row against current evidence before sorting the edits.
    const attack=events[index].attack_start;
    const source=(polyphonic && Number.isFinite(attack) && matches.find(item=>item.attack_start===attack))
      || (polyphonic && matches.find(item=>item.end===note.end)) || matches[0];
    if(source && Number.isFinite(source.attack_start))note.attack_start=source.attack_start;
    else if(source)delete note.attack_start;
    if(kind==='melody'&&source){note.continuesFromPrevious=Boolean(source.continuesFromPrevious);
      note.continuesToNext=Boolean(source.continuesToNext&&source.end===note.end);}
  });
  clean.sort((a,b)=>(a.time ?? a.start)-(b.time ?? b.start));
  let previous=bar.start;
  const releases = new Map();
  clean.forEach(event=>{
    const start=event.time ?? event.start;
    if(!Number.isFinite(start) || start<bar.start || start>=end) throw new Error('Onsets must be inside this bar.');
    if(kind==='drums') {
      if(!['kick','snare','tom','hihat','cymbal'].includes(event.instrument)) throw new Error('Choose a supported drum class.');
    } else {
      if(!Number.isFinite(event.end) || event.end<=start || event.end>end ||
          (!polyphonic && start<previous-1e-6)) throw new Error('Use positive durations inside this bar. Classic melody and chord events must not overlap.');
      // Preserve valid imported MIDI pitches in the reviewer, even when the
      // detector or selected tuning has a narrower range. The notation layer
      // flags unplayable positions; only invalid MIDI values are rejected.
      if(original && (!Number.isInteger(event.midi) || event.midi<0 || event.midi>127))
        throw new Error((kind==='bass'?'Bass':'Vocal')+' pitches must be MIDI 0–127.');
      if(polyphonic) {
        if(start < (releases.get(event.midi) ?? bar.start)-1e-6) throw new Error('Notes of the same pitch must not overlap.');
        releases.set(event.midi, event.end);
      }
      if(kind==='chords' && (!event.chord || Math.abs(start-previous)>1e-6)) throw new Error('Chords must cover the bar without gaps.');
      previous=event.end;
    }
  });
  if(kind==='chords') {
    if(!clean.length || Math.abs(previous-end)>1e-6) throw new Error('Chords must cover the complete bar.');
    captureDetectedChords(bar,end,Number(chart.key_offset) || 0);
    const old=transcriptionRawEvents(chart,bar,end,kind);
    bar.chord_events=clean.map(event=>{
      const source=old.find(item=>item.start===event.start && item.end===event.end) || {};
      // Keep acoustic evidence for inspection; never reuse its confidence as a
      // confidence in the manually supplied chord.
      const result={...source,...event};
      delete result.confidence;delete result.chord_confidence;
      return result;
    });
    bar.chord=clean.reduce((a,b)=>b.end-b.start>a.end-a.start?b:a).chord;
    delete bar.confidence;delete bar.chord_confidence;
  }
  const entry=(bar.transcription_review ||= {})[kind] ||= {};
  entry.basis=transcriptionBasis(chart,bar,end,kind);
  if(kind!=='chords') entry.events=clean;
  entry.verified=null;
}

function resetTranscriptionCorrection(chart,bar,end,kind) {
  const entry=bar.transcription_review?.[kind];
  if(kind==='chords' && Array.isArray(entry?.detected) && entry.detected.length) {
    const bounds=entry.capture_bounds || [entry.detected[0]?.start,entry.detected.at(-1)?.end];
    if(bounds[0]!==bar.start || bounds[1]!==end)throw new Error('Bar timing changed. Edit events to the current bar instead of restoring old bounds.');
    const copy={chord_events:JSON.parse(JSON.stringify(entry.detected))};
    const semitones=(Number(chart.key_offset) || 0)-(entry.capture_offset || 0);
    if(semitones)transposeBarChordFields(copy,semitones);
    bar.chord_events=copy.chord_events;
    const dominant=bar.chord_events.reduce((a,b)=>b.end-b.start>a.end-a.start?b:a);
    bar.chord=dominant.chord;
    for(const field of ['confidence','chord_confidence','pitch_confidence','alternatives','evidence','bass_reference','debug','evidence_stale','evidence_history','manual']) {
      if(dominant[field]===undefined)delete bar[field];
      else bar[field]=typeof dominant[field]==='object' && dominant[field]!==null ? JSON.parse(JSON.stringify(dominant[field])) : dominant[field];
    }
  }
  if(bar.transcription_review)delete bar.transcription_review[kind];
}

function transcriptionReviewStatus(chart,bar,end,kind) {
  const entry=bar.transcription_review?.[kind];
  if(['drums','melody'].includes(kind) && chart[kind]?.stale) return 'Needs review';
  if(entry?.basis && entry.basis!==transcriptionBasis(chart,bar,end,kind)) return 'Needs review';
  if(!entry?.verified)return 'Unverified';
  if(!transcriptionModelSourceCurrent(chart,kind))return 'Needs review';
  const current=transcriptionVerificationEvents(chart,bar,end,kind);
  if(entry?.verified && entry.verified.events!==current)return 'Needs review';
  return entry?.verified?.events===current && entry.basis===transcriptionBasis(chart,bar,end,kind) ? 'Verified' : 'Unverified';
}

function verifyTranscription(chart,bar,end,kind,verified) {
  if(verified && (!transcriptionModelSourceCurrent(chart,kind) || (['drums','melody'].includes(kind) && (!chart[kind]?.ok || chart[kind].stale)) || (kind==='bass' && !hasReviewedBassEvents(chart,bar,end)))) return false;
  const entry=(bar.transcription_review ||= {})[kind] ||= {};
  if (!verified && fullMixTranscriptionTrack(chart,kind)) {entry.verified=null;return true;}
  // A stale correction must be reset or edited before accepting new evidence.
  if(verified && entry.events && entry.basis!==transcriptionBasis(chart,bar,end,kind)) return false;
  entry.basis=transcriptionBasis(chart,bar,end,kind);
  entry.verified=verified ? {at:new Date().toISOString(),events:transcriptionVerificationEvents(chart,bar,end,kind)} : null;
  return true;
}

function hasReviewedBassEvents(chart,bar,end) {
  const entry=bar?.transcription_review?.bass;
  return Array.isArray(bar?.bass_events) || (Array.isArray(entry?.events) && entry.basis===transcriptionBasis(chart,bar,end,'bass'));
}

function reviewedBassTrack(chart) {
  if (!chart.bars.some((bar,i)=>Array.isArray(bar.transcription_review?.bass?.events) &&
      bar.transcription_review.bass.basis===transcriptionBasis(chart,bar,chart.bars[i+1]?.start??chart.duration,'bass')))
    return chart.bars.flatMap(bar=>bar.bass_events||[]);
  return chart.bars.flatMap((bar,i)=>effectiveTranscriptionEvents(chart,bar,chart.bars[i+1]?.start ?? chart.duration,'bass',i));
}

function reviewedMelodyTrack(chart) {
  const raw = chart.melody?.events || [];
  const edits = (chart.bars || []).flatMap((bar, i) => {
    const entry = bar.transcription_review?.melody, end = chart.bars[i + 1]?.start ?? chart.duration;
    return Array.isArray(entry?.events) && entry.basis === transcriptionBasis(chart, bar, end, 'melody')
      ? [{start: bar.start, end, events: entry.events}] : [];
  });
  if (!edits.length) return raw;
  // Replace only the reviewed interval. In particular, retain any raw attack
  // before the first charted bar and any tail outside the edited measure.
  const pieces = edits.flatMap(edit => edit.events.map(note => {
    // A retimed onset can still own the original outgoing tie across barlines.
    // Match only a unique raw note with the same pitch crossing edit.end.
    if (note.end !== edit.end || (note.attack_start ?? note.start) !== note.start) return {...note};
    const matches = raw.filter(source => source?.midi === note.midi &&
      source.start < edit.end && source.end > edit.end);
    if (matches.length !== 1) return {...note};
    const [source] = matches;
    const overlapStart = Math.max(edit.start, source.start);
    if (edit.events.some(other => other !== note && other.midi === note.midi &&
        other.start < edit.end && other.end > overlapStart)) return {...note};
    return {...note, attack_start: source.start};
  }));
  for (const note of raw) {
    if (!note || !Number.isFinite(note.start) || !Number.isFinite(note.end)) continue;
    let start = note.start;
    for (const edit of edits) {
      if (edit.end <= start) continue;
      if (edit.start >= note.end) break;
      if (start < edit.start) pieces.push({...note, start, end: edit.start, attack_start: note.start});
      start = edit.end;
    }
    if (start < note.end) pieces.push({...note, start, attack_start: note.start});
  }
  const merged = [], lastByAttack = new Map();
  for (const note of pieces.sort((a, b) => a.start - b.start)) {
    const attack = `${note.midi}:${note.attack_start ?? note.start}`;
    const prior = lastByAttack.get(attack);
    // A changed pitch or a muted span intentionally breaks the tie. Unlike
    // rounded MIDI ticks, equal source seconds distinguish a real join.
    if (prior?.end === note.start) prior.end = note.end;
    else {
      merged.push(note);
      lastByAttack.set(attack, note);
    }
  }
  return merged;
}

function reviewedDrumTrack(chart,start=-Infinity,end=Infinity) {
  const inside=hit=>hit.time>=start && hit.time<end;
  let events=(chart.drums?.events || []).filter(inside);
  // Only inspect edited owners intersecting the requested interval. Rebuilding
  // the complete effective track for every measure makes long sheets quadratic.
  chart.bars.forEach((bar,i)=>{
    const stop=chart.bars[i+1]?.start ?? chart.duration,entry=bar.transcription_review?.drums;
    if(stop<=start || bar.start>=end || !entry?.events || entry.basis!==transcriptionBasis(chart,bar,stop,'drums'))return;
    events=events.filter(hit=>hit.time<bar.start || hit.time>=stop);
    events.push(...entry.events.filter(inside));
  });
  return events.sort((a,b)=>a.time-b.time);
}

function transcriptionVerificationEvents(chart,bar,end,kind) {
  if(kind==='melody'){
    const index=chart.bars?.indexOf(bar) ?? -1;
    // Precision changes written durations, but must not invalidate source edits.
    const resolution=Number(typeof state==='undefined'?16:state.melodyNotation?.resolution)===32?32:16;
    const evidence=index>=0?[index-1,index,index+1].filter(i=>i>=0&&i<chart.bars.length).map(i=>{
      const owner=chart.bars[i],stop=chart.bars[i+1]?.start ?? chart.duration;
      // Neighbouring attacks establish cross-bar tuplets as well as sustain
      // ties, so verification must include the complete adjacent evidence.
      return effectiveTranscriptionEvents(chart,owner,stop,kind);
    }):[effectiveTranscriptionEvents(chart,bar,end,kind)];
    return JSON.stringify({resolution,evidence});
  }
  if (kind === 'bass') {
    const index = chart.bars?.indexOf(bar) ?? -1;
    if (index >= 0) {
      // Adjacent reviewed releases and onsets can remove a tie even when the
      // current bar's own original events have not changed.
      const own=effectiveTranscriptionEvents(chart,bar,end,kind,index);
      const context={};
      for(const [i,boundary,side] of [[index-1,bar.start,'previous'],[index+1,end,'next']]){
        if(i<0||i>=chart.bars.length||!own.some(note=>Math.abs((side==='previous'?note.start:note.end)-boundary)<=.005))continue;
        const owner=chart.bars[i],stop=chart.bars[i+1]?.start??chart.duration;
        context[side]=effectiveTranscriptionEvents(chart,owner,stop,kind,i)
          .filter(note=>Math.abs((side==='previous'?note.end:note.start)-boundary)<=.005);
      }
      if(Object.keys(context).length)return JSON.stringify({own,context});
    }
  }
  // A near-barline hit may be engraved on the next downbeat. Include adjacent
  // original-time hits so editing their owning bar also invalidates this review.
  return JSON.stringify(kind==='drums' ? reviewedDrumTrack(chart,bar.start-.035,end+.035)
    : effectiveTranscriptionEvents(chart,bar,end,kind));
}

function chartDisplayTitle(chart,audio={}) {
  const clean=value=>String(value || '').replace(/\s*\[[\w-]{11}\]\s*$/,'').trim();
  const title=clean(chart?.title) || clean(audio.title) || 'Untitled';
  return audio.artist && title===clean(audio.title) ? `${title} — ${audio.artist}` : title;
}

function parseReviewPitch(value) {
  if(/^\d+$/.test(String(value).trim()))return Number(value);
  const match=/^([A-Ga-g])([#b♯♭]?)(-?\d)$/.exec(String(value).trim());
  if(!match)return NaN;
  return (Number(match[3])+1)*12+{C:0,D:2,E:4,F:5,G:7,A:9,B:11}[match[1].toUpperCase()]
    +(['#','♯'].includes(match[2])?1:['b','♭'].includes(match[2])?-1:0);
}

function transcriptionSheetStatus(chart,kind) {
  const verified=chart.bars.filter((bar,i)=>transcriptionReviewStatus(chart,bar,chart.bars[i+1]?.start ?? chart.duration,kind)==='Verified').length;
  return verified===chart.bars.length ? 'Manually verified' : `Unverified estimate · ${verified}/${chart.bars.length} bars reviewed`;
}

let reviewPlayer=null;
function stopTranscriptionListen() {
  if(reviewPlayer) {
    if(reviewPlayer.reviewFrame!==undefined)cancelAnimationFrame(reviewPlayer.reviewFrame);
    reviewPlayer.pause();reviewPlayer.src='';reviewPlayer=null;
  }
}

// Optional transcription adapters analyze the original recording, not an
// isolated lane. Never silently substitute a different stem as review evidence.
function fullMixTranscriptionTrack(chart, kind) {
  const track=kind==='bass' ? chart?.bass_transcription : ['melody','drums'].includes(kind) ? chart?.[kind] : null;
  return track?.source==='full mix' && ['dettato','sheetsage2-refined'].includes(track.model || track.engine) ? track : null;
}
function transcriptionModelSourceCurrent(chart, kind) {
  const track=fullMixTranscriptionTrack(chart,kind);
  if (!track) return true;
  const audio=typeof state==='undefined' ? null : state.audio;
  const actual=audio?.content_sha256,expected=track.source_content_sha256;
  // A saved structure hash describes old evidence, not a verified current
  // recording. Require the media receipt even if structure still matches.
  return Boolean(audio?.url && audio.exists!==false && !audio.sourceMismatch && !track.stale &&
    typeof actual==='string' && /^[a-f0-9]{64}$/i.test(actual) &&
    typeof expected==='string' && actual.toLowerCase()===expected.toLowerCase());
}
function transcriptionVerificationIntent(chart,bar,end,kind,status) {
  const sourceCurrent=transcriptionModelSourceCurrent(chart,kind);
  const verified=status!=='Verified' && !(fullMixTranscriptionTrack(chart,kind) &&
    !sourceCurrent && bar.transcription_review?.[kind]?.verified);
  const blocked=verified && (!sourceCurrent || (['drums','melody'].includes(kind) && (!chart[kind]?.ok || chart[kind].stale))
    || (kind==='bass' && !hasReviewedBassEvents(chart,bar,end)));
  return {verified,blocked};
}
function transcriptionAudioRow(chart, source) {
  if (source === 'full_mix') return state.audio;
  const track=fullMixTranscriptionTrack(chart,source);
  if (track) {
    return transcriptionModelSourceCurrent(chart,source) ? state.audio : null;
  }
  if (!chart?.stems?.ok) return null;
  const lane = source === 'melody' ? (chart.melody?.source === 'vocals_lead' ? 'vocals_lead' : 'vocals') : source;
  return lane === 'vocals_lead' ? StemManifest.isolatedLeadLane(chart.stems)
    : StemManifest.preferredRows(chart.stems?.stems).find(stem => stem.name === lane && StemManifest.usable(stem));
}

function applyTranscriptionListenSettings() {
  if (!reviewPlayer) return;
  reviewPlayer.volume = Math.max(0, Math.min(1, Number(state.masterVolume) || 0));
  const rate = Math.max(.25, Math.min(2, Number(state.playbackRate) || 1));
  if (typeof setMediaPlaybackRate === 'function') setMediaPlaybackRate(reviewPlayer, rate);
  else reviewPlayer.playbackRate = rate;
}

async function listenTranscriptionBar(chart,bar,end,source='full_mix') {
  if (state.chart !== chart) return;
  const measureEnd=()=>{
    if(!Array.isArray(chart.bars))return end; // Embedded interval-only audition.
    const index=chart.bars.indexOf(bar);
    return index<0 ? null : (chart.bars[index+1]?.start ?? chart.duration ?? end);
  };
  // A stale button must not stop a newer audition or the main transport.
  if(measureEnd()!==end){setStatus('The reviewed bar changed. Listen again.');return;}
  stopTranscriptionListen();
  const row = transcriptionAudioRow(chart, source);
  const ref = value => value?.url ? StemManifest.takeIdentity(value) : null;
  const take = ref(row);
  if (!take) {setStatus(fullMixTranscriptionTrack(chart,source) ? 'The analysed full mix receipt is unverified. Relink the original recording before listening.' : 'This audio source is unavailable.');return;}
  if (!Number.isFinite(bar.start) || !Number.isFinite(end) || bar.start < 0 || end <= bar.start) {
    setStatus('This bar has an invalid playback interval.');return;
  }
  elements.audioPlayer.pause();pauseStems();stopStudyPlayback();
  if (typeof stopMetronome === 'function') stopMetronome();
  // The audition belongs to the source interval selected when the user clicked.
  // Retiming/removing the measure while media is preparing must not move that audition.
  const start=bar.start;
  const player=new Audio(row.url);player.preload='auto';player.muted=true;reviewPlayer=player;
  applyTranscriptionListenSettings();
  const current = () => {
    if (reviewPlayer !== player) return false;
    if (state.chart === chart && ref(transcriptionAudioRow(chart, source)) === take) {
      if (bar.start===start && measureEnd()===end) return true;
      stopTranscriptionListen();setStatus('The reviewed bar changed. Listen again.');return false;
    }
    stopTranscriptionListen();setStatus('The reviewed source take changed. Listen again.');return false;
  };
  const coversBar=()=>{
    if (!current()) return false;
    if (Number.isFinite(player.duration) && (player.duration <= start || player.duration + 0.05 < end)) {
      stopTranscriptionListen();setStatus('This source does not cover the reviewed bar.');return false;
    }
    return true;
  };
  const seek=()=>{if(coversBar())player.currentTime=start;};
  player.addEventListener('durationchange',coversBar);
  player.addEventListener('loadedmetadata',seek,{once:true});seek();
  if (!current()) return;
  const checkBoundary=()=>{if(current() && player.currentTime>=end)stopTranscriptionListen();};
  player.addEventListener('timeupdate',checkBoundary);
  player.addEventListener('ended',()=>{
    if(!current())return;
    const early=player.currentTime+.05<end;
    stopTranscriptionListen();
    if(early)setStatus('This source ended before the reviewed bar finished.');
  });
  player.addEventListener('error',()=>{if(current()){stopTranscriptionListen();setStatus('Review audio could not be played.');}});
  try {
    // Like Passage Lab, prime silently: an unseekable server may accept
    // currentTime yet decode from zero, and play() may settle before a rewind.
    const deadline=Date.now()+8000;
    const playReady=async()=>{
      let timer;
      try {
        await Promise.race([player.play(),new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(new Error('Unable to prepare the reviewed bar.')),Math.max(0,deadline-Date.now()));
        })]);
      } finally {clearTimeout(timer);}
    };
    await playReady();
    if(!current()){player.pause();return;}
    if(!coversBar())return;
    const canSeekToStart=()=>!player.seekable||Array.from({length:player.seekable.length},(_,i)=>i).some(i=>
      player.seekable.start(i)<=start&&start<=player.seekable.end(i));
    if(!canSeekToStart()&&Math.abs(player.currentTime-start)>.08)throw new Error('This source cannot seek to the reviewed bar.');
    player.pause();
    player.currentTime=start;
    const unsettled=()=>player.seeking||player.readyState<3;
    while(unsettled()){
      if(!current())return;
      if(Date.now()>=deadline)throw new Error('Unable to prepare the reviewed bar.');
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    if(!current())return;
    if(Math.abs(player.currentTime-start)>.08)throw new Error('This source cannot seek to the reviewed bar.');
    await playReady();
    if(!current()){player.pause();return;}
    if(player.paused||unsettled()||Math.abs(player.currentTime-start)>.12)throw new Error('Unable to start the reviewed bar at its selected time.');
    player.muted=false;
    const tick=()=>{
      checkBoundary();
      if(reviewPlayer===player)player.reviewFrame=requestAnimationFrame(tick);
    };
    tick();
  }
  catch(error){if(current()){stopTranscriptionListen();setStatus(error.message);}}
}
function renderTranscriptionReview() {
  const panel=document.getElementById('transcriptionReview');
  if(!panel) return;
  const chart=state.chart,bar=chart?.bars[state.selectedIndex];
  panel.hidden=!bar;if(!bar)return;
  const kind=state.reviewKind || (state.chartRenderer==='numbered'?'melody':['bass','drums','melody'].includes(state.chartRenderer)?state.chartRenderer:'chords');
  const end=barEndTime(state.selectedIndex),entry=bar.transcription_review?.[kind];
  const modelTrack=fullMixTranscriptionTrack(chart,kind);
  const signature=JSON.stringify([state.selectedIndex,kind,transcriptionBasis(chart,bar,end,kind),entry,chart.drums?.stale,chart.melody?.stale,
    state.audio?.url || '',state.audio?.exists !== false,Boolean(state.audio?.sourceMismatch),
    modelTrack && [modelTrack.source,modelTrack.model || modelTrack.engine,modelTrack.source_content_sha256,modelTrack.stale,transcriptionModelSourceCurrent(chart,kind)],
    ['melody','bass','drums'].includes(kind)?transcriptionVerificationEvents(chart,bar,end,kind):null]);
  if(panel._signature===signature && panel._chart===chart && panel._bar===bar)return;
  panel._signature=signature;panel._chart=chart;panel._bar=bar;
  const text=(tag,value,className='')=>{const n=document.createElement(tag);n.textContent=value;n.className=className;return n;};
  const summary=panel.querySelector('summary'),body=panel.querySelector('.transcription-review-body');
  const status=transcriptionReviewStatus(chart,bar,end,kind);
  summary.textContent=`Review transcription · Bar ${displayedBarNumber(bar, state.selectedIndex)} · ${status}`;
  body.replaceChildren();
  const controls=text('div','','transcription-review-controls'),select=document.createElement('select');
  select.setAttribute('aria-label','Review instrument');
  for(const [value,label] of [['chords','Chords'],['bass','Bass notes'],['drums','Drum hits'],['melody','Vocal melody']]) {
    const option=text('option',label);option.value=value;select.append(option);
  }
  select.value=kind;select.onchange=()=>{state.reviewKind=select.value;renderTranscriptionReview();renderChartReasonPane();};controls.append(select);
  const button=(label,run)=>{const n=text('button',label);n.type='button';n.onclick=run;return n;};
  if(modelTrack) controls.append(button('Listen to analysed mix',()=>listenTranscriptionBar(chart,bar,end,kind)));
  else {
    controls.append(button('Listen to bar',()=>listenTranscriptionBar(chart,bar,end)));
    if(kind!=='chords') controls.append(button('Listen to stem',()=>listenTranscriptionBar(chart,bar,end,kind)));
  }
  controls.append(button('Stop',stopTranscriptionListen));
  const intent=transcriptionVerificationIntent(chart,bar,end,kind,status);
  const verify=button(intent.verified?'Mark verified':'Mark unverified',()=>{
    if(!verifyTranscription(chart,bar,end,kind,intent.verified)) {setStatus(!transcriptionModelSourceCurrent(chart,kind)?'Relink the verified original recording before verifying model notes.':'Reset stale edits or refresh analysis before verifying.');return;}
    renderChartPreview();renderTranscriptionReview();renderChartReasonPane();
  });
  verify.disabled=intent.blocked;
  controls.append(verify);body.append(controls);
  body.append(text('p',modelTrack ? 'Estimated notes from the full recording, not an isolated stem. Listen to the analysed mix before verifying pitches, timing and instrument labels.' : kind==='melody'?'Review original vocal pitches against the vocals stem. The score follows display transposition. Check harmonies, octave errors, slides and repeated syllables.':kind==='drums' ? 'Kit classes are model guesses. Scores are model activations, not accuracy. Environmental percussion may not fit these classes.'
    : kind==='bass' ? 'Measured low-register pitches; instrument and fingering are interpretations. Different bass pitches can overlap in the event editor and MIDI; a single-voice score may simplify them. Periodicity is signal evidence, not transcription accuracy.'
      : 'Detected chords and manual reference candidates are separate. A reference note never changes the detector.','study-muted'));
  if(kind==='drums') {
    const boundary=drumBarEvents(chart,bar,end).filter(hit=>hit.time<bar.start || hit.time>=end);
    boundary.forEach(hit=>{
      const owner=chart.bars.findIndex((item,i)=>hit.time>=item.start && hit.time<(chart.bars[i+1]?.start ?? chart.duration));
      if(owner>=0)body.append(button(`Boundary hit ${hit.time.toFixed(3)}s — edit in Bar ${displayedBarNumber(chart.bars[owner], owner)}`,()=>selectBar(owner,true)));
    });
  }
  const raw=transcriptionRawEvents(chart,bar,end,kind),effective=effectiveTranscriptionEvents(chart,bar,end,kind);
  const detected=kind==='chords' ? entry?.detected || raw : raw;
  const evidence=document.createElement('details');evidence.append(text('summary','Original detection evidence'));
  const list=text('ul','','transcription-evidence');
  detected.forEach(event=>{
    const label=kind==='drums' ? `${event.time.toFixed(3)}s · ${DRUM_PARTS[event.instrument]?.name || event.instrument} · activation ${event.score?.toFixed(2) ?? 'unavailable'}`
      : kind==='melody'?`${event.source_start.toFixed(3)}–${event.source_end.toFixed(3)}s · MIDI ${event.midi} · estimated vocal pitch`
      : `${event.start.toFixed(3)}–${event.end.toFixed(3)}s · ${kind==='bass' ? `${bassPitchLabel(event.midi)} · periodicity ${event.confidence?.toFixed(2) ?? 'unavailable'}` : `${event.chord} · score ${event.confidence?.toFixed(2) ?? 'unavailable'}`}`;
    list.append(text('li',label));
  });
  if(!detected.length)list.append(text('li','No detected events.'));
  evidence.append(list);body.append(evidence);
  const ref=text('label','Reference candidate / review note (manual) '),input=document.createElement('input');
  input.type='text';input.value=entry?.reference || '';input.placeholder='Optional; not used by analysis';
  input.onchange=()=>{const item=(bar.transcription_review ||= {})[kind] ||= {};item.reference=input.value;};ref.append(input);body.append(ref);
  const editor=document.createElement('details');editor.append(text('summary','Edit events'));
  const form=document.createElement('form'),rows=text('div','','transcription-edit-rows'),error=text('p','','drum-error');
  const stale=kind!=='chords' && entry?.events && entry.basis!==transcriptionBasis(chart,bar,end,kind);
  if(stale)editor.append(text('p','Previous edits no longer match the current evidence. Review and apply them again, or reset to discard them.','drum-error'));
  const rowSources=new Map();
  const addRow=event=>{
    const row=text('div','','transcription-edit-row');
    if(!stale && ['bass','melody'].includes(kind) && Number.isFinite(event.attack_start)){
      rowSources.set(row,event);
      if(event.attack_start<event.start)row.append(text('small',`From ${event.attack_start.toFixed(3)}s`,'study-muted'));
    }
    const field=(name,value,type='number')=>{const label=text('label',name==='midi'?'Pitch (e.g. C2)':name),n=document.createElement('input');
      n.type=type;n.value=value ?? '';if(type==='number')n.step=name==='midi'?'1':'any';n.name=name;n.required=true;label.append(n);row.append(label);};
    field(kind==='drums'?'time':'start',event.time ?? event.start);
    if(kind!=='drums')field('end',event.end);
    if(kind==='drums') {
      const n=document.createElement('select');n.name='instrument';n.setAttribute('aria-label','Drum class');
      Object.entries(DRUM_PARTS).forEach(([value,part])=>{const o=text('option',part.name);o.value=value;n.append(o);});n.value=event.instrument || 'kick';row.append(n);
    } else field(['bass','melody'].includes(kind)?'midi':'chord',['bass','melody'].includes(kind)?bassPitchLabel(event.midi):event.chord,'text');
    row.append(button('Remove',()=>row.remove()));rows.append(row);
  };
  (stale?entry.events:effective).forEach(addRow);
  form.append(rows,button('Add event',()=>addRow({start:bar.start,end,time:bar.start,midi:36,chord:'N.C.'})),error);
  const save=text('button','Apply edits');save.type='submit';form.append(save);
  form.onsubmit=event=>{
    event.preventDefault();
    if(state.chart!==chart || chart.bars[state.selectedIndex]!==bar){error.textContent='Select this bar again before editing.';return;}
    const events=[...rows.children].map(row=>{
      const edit=Object.fromEntries([...row.querySelectorAll('input,select')].map(n=>
        [n.name,n.name==='midi'?parseReviewPitch(n.value):n.type==='number'?Number(n.value):n.value]));
      const source=rowSources.get(row);
      if(source && source.start===edit.start && source.midi===edit.midi)edit.attack_start=source.attack_start;
      return edit;
    });
    try {setTranscriptionCorrection(chart,bar,end,kind,events);renderBars();renderTimeline();updateRowState();}
    catch(failure){error.textContent=failure.message;}
  };
  form.append(button('Reset edits',()=>{
    try {resetTranscriptionCorrection(chart,bar,end,kind);renderBars();renderTimeline();updateRowState();}
    catch(failure){error.textContent=failure.message;}
  }));
  editor.append(form);body.append(editor);
}

// A separately analyzed track survives chord reanalysis. Only transfer its
// review to exactly matching measure bounds; retain other reviews for recovery.
function preserveTrackReviews(chart, previousChart, kind) {
  const archived=[...(previousChart[kind].previous_reviews || [])];
  (previousChart.bars || []).forEach((bar,index)=>{
    const entry=bar.transcription_review?.[kind];
    if(!entry)return;
    const end=previousChart.bars[index+1]?.start ?? previousChart.duration;
    const target=(chart.bars || []).find((next,i)=>next.start===bar.start &&
      (chart.bars[i+1]?.start ?? chart.duration)===end);
    const copy=JSON.parse(JSON.stringify(entry));
    if(target)(target.transcription_review ||= {})[kind]=copy;
    else archived.push({start:bar.start,end,review:copy});
  });
  if(archived.length)chart[kind].previous_reviews=archived;
}
