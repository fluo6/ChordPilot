const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript,plain}=require('./helpers/load-script');
const BassTuning=require('../../src/renderer/bass-tuning.js');
const names=['transcriptionBasis','transcriptionReviewStatus','setTranscriptionCorrection','effectiveTranscriptionEvents','verifyTranscription','captureDetectedChords','chartDisplayTitle','hasReviewedBassEvents','reviewedBassTrack','parseReviewPitch','resetTranscriptionCorrection','transcriptionVerificationIntent'];
const transpose=loadScript('src/renderer/transpose.js',['transposeBarChordFields'],{PITCH_NAMES:['C','C#','D','Eb','E','F','F#','G','Ab','A','Bb','B'],ENHARMONIC_TO_PITCH:{}});
const api=(state={})=>loadScript('src/renderer/transcription-review.js',names,{...transpose,state});

test('changing melody rhythm precision requires review while preserving manual corrections',()=>{
  const state={melodyNotation:{resolution:16,cleanChords:true}},a=api(state);
  const chart={duration:2,bars:[{start:0}],melody:{ok:true,events:[{start:0,end:1,midi:60}]}};
  const bar=chart.bars[0];
  a.setTranscriptionCorrection(chart,bar,2,'melody',[{start:0,end:1,midi:62}]);
  a.verifyTranscription(chart,bar,2,'melody',true);
  state.melodyNotation.cleanChords=false;
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,'melody'),'Verified');
  state.melodyNotation.resolution=32;
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,'melody'),'Needs review');
  assert.equal(a.effectiveTranscriptionEvents(chart,bar,2,'melody')[0].midi,62);
  assert.equal(a.verifyTranscription(chart,bar,2,'melody',true),true);
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,'melody'),'Verified');
});

test('melody corrections preserve raw concert pitch and invalidate verification after model changes',()=>{
  const a=api(),chart={source_path:'song.wav',duration:4,bars:[{start:0},{start:2}],melody:{ok:true,model:'v1',fingerprint:'a',events:[{start:1,end:3,midi:72}]}};
  const bar=chart.bars[0],saved=JSON.stringify(chart.melody);
  const raw=a.effectiveTranscriptionEvents(chart,bar,2,'melody');assert.equal(raw[0].end,2);assert.equal(raw[0].continuesToNext,true);
  a.setTranscriptionCorrection(chart,bar,2,'melody',[{start:1,end:2,midi:73}]);
  assert.equal(a.effectiveTranscriptionEvents(chart,bar,2,'melody')[0].midi,73);assert.equal(JSON.stringify(chart.melody),saved);
  assert.equal(a.verifyTranscription(chart,bar,2,'melody',true),true);
  assert.throws(()=>a.setTranscriptionCorrection(chart,bar,2,'melody',[{start:1,end:2,midi:200}]),/MIDI/);
  chart.melody.model='v2';assert.equal(a.transcriptionReviewStatus(chart,bar,2,'melody'),'Needs review');
  chart.melody.stale=true;assert.equal(a.verifyTranscription(chart,bar,2,'melody',true),false);
});
test('pitch-correcting both halves of a melody sustain retains ties and neighbour edits invalidate verification',()=>{
  const a=api(),chart={source_path:'song.wav',duration:4,bars:[{start:0},{start:2}],melody:{ok:true,model:'v1',events:[{start:1,end:3,midi:72}]}};
  const [first,second]=chart.bars;
  a.setTranscriptionCorrection(chart,first,2,'melody',[{start:1,end:2,midi:73}]);
  a.setTranscriptionCorrection(chart,second,4,'melody',[{start:2,end:3,midi:73}]);
  assert.equal(a.effectiveTranscriptionEvents(chart,first,2,'melody')[0].continuesToNext,true);
  assert.equal(a.effectiveTranscriptionEvents(chart,second,4,'melody')[0].continuesFromPrevious,true);
  a.verifyTranscription(chart,second,4,'melody',true);
  a.setTranscriptionCorrection(chart,first,2,'melody',[]);
  assert.equal(a.transcriptionReviewStatus(chart,second,4,'melody'),'Needs review');
});

test('editing a later neighbouring tuplet attack invalidates the preceding melody review',()=>{
  const a=api(),chart={duration:3,bars:[{start:0},{start:1.5}],melody:{ok:true,events:[
    {start:1,end:4/3,midi:60},{start:4/3,end:5/3,midi:62},{start:5/3,end:2,midi:64}]}};
  const [first,second]=chart.bars;
  a.setTranscriptionCorrection(chart,second,3,'melody',[{start:1.5,end:5/3,midi:62},{start:5/3,end:2,midi:64}]);
  assert.equal(a.verifyTranscription(chart,first,1.5,'melody',true),true);
  a.setTranscriptionCorrection(chart,second,3,'melody',[{start:1.5,end:5/3,midi:62}]);
  assert.equal(a.transcriptionReviewStatus(chart,first,1.5,'melody'),'Needs review');
});
function fixture(){return {source_path:'song.wav',beat_times:[0,.5,1,1.5,2],analysis_engine:{options:{}},
  drums:{ok:true,fingerprint:'model-a',events:[{time:.25,instrument:'kick',score:.8}]},
  duration:2,bars:[{start:0,chord:'C',chord_events:[{start:0,end:2,chord:'C',confidence:.7}],bass_events:[{start:.1,end:1.8,midi:36,confidence:.98,attack_start:.1}]}]};}

test('corrections preserve original predictions and require explicit verification',()=>{
  const a=api(),chart=fixture(),bar=chart.bars[0],original=JSON.stringify(bar.bass_events);
  const edited=[{start:.2,end:1.7,midi:38}];
  a.setTranscriptionCorrection(chart,bar,2,'bass',edited);
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,'bass'),'Unverified');
  assert.equal(JSON.stringify(bar.bass_events),original);
  const effective=a.effectiveTranscriptionEvents(chart,bar,2,'bass');
  assert.equal(effective[0].midi,38);assert.equal(effective[0].confidence,undefined);
  assert.equal(a.verifyTranscription(chart,bar,2,'bass',true),true);
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,'bass'),'Verified');
  effective[0].midi=12;assert.equal(a.effectiveTranscriptionEvents(chart,bar,2,'bass')[0].midi,38);
  const restored=JSON.parse(JSON.stringify(chart));
  assert.equal(a.transcriptionReviewStatus(restored,restored.bars[0],2,'bass'),'Verified');
});

test('changed evidence, bar bounds or corrections invalidate verification',()=>{
  const a=api(),chart=fixture(),bar=chart.bars[0];
  a.setTranscriptionCorrection(chart,bar,2,'bass',[{start:.2,end:1.7,midi:38}]);
  a.verifyTranscription(chart,bar,2,'bass',true);
  bar.bass_events[0].midi=37;
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,'bass'),'Needs review');
  assert.equal(a.effectiveTranscriptionEvents(chart,bar,2,'bass')[0].midi,37);
  assert.equal(a.transcriptionReviewStatus(chart,bar,2.1,'bass'),'Needs review');
  a.setTranscriptionCorrection(chart,bar,2,'bass',[{start:.2,end:1.7,midi:39}]);
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,'bass'),'Unverified');
});

test('drum class scores are preserved only on raw events and stale stems cannot be verified',()=>{
  const a=api(),chart=fixture(),bar=chart.bars[0];
  a.setTranscriptionCorrection(chart,bar,2,'drums',[{time:.3,instrument:'snare'}]);
  assert.equal(a.effectiveTranscriptionEvents(chart,bar,2,'drums')[0].score,undefined);
  a.verifyTranscription(chart,bar,2,'drums',true);chart.drums.fingerprint='model-b';
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,'drums'),'Needs review');
  chart.drums.stale=true;assert.equal(a.verifyTranscription(chart,bar,2,'drums',true),false);
  assert.deepEqual(plain(chart.drums.events),[{time:.25,instrument:'kick',score:.8}]);
});

test('edits reject invalid ranges, unknown classes, same-pitch overlapping bass and chord gaps',()=>{
  const a=api(),chart=fixture(),bar=chart.bars[0];
  for(const [kind,events] of [['bass',[{start:0,end:3,midi:36}]],['bass',[{start:0,end:1,midi:36},{start:.5,end:2,midi:36}]],
    ['drums',[{time:1,instrument:'water'}]],['chords',[{start:.1,end:2,chord:'C'}]]]) {
    assert.throws(()=>a.setTranscriptionCorrection(chart,bar,2,kind,events));
  }
  a.setTranscriptionCorrection(chart,bar,2,'bass',[]);
  assert.deepEqual(plain(a.effectiveTranscriptionEvents(chart,bar,2,'bass')),[]);
});

test('original chord snapshots and reference candidates never replace detected labels',()=>{
  const a=api(),chart=fixture(),bar=chart.bars[0];
  a.captureDetectedChords(bar,2);bar.chord_events[0].chord='Cm';a.captureDetectedChords(bar,2);
  assert.equal(bar.transcription_review.chords.detected[0].chord,'C');
  bar.transcription_review.chords.reference='F7';
  assert.equal(a.effectiveTranscriptionEvents(chart,bar,2,'chords')[0].chord,'Cm');
});

test('chart headings use compact song metadata while preserving custom titles',()=>{
  const {chartDisplayTitle}=api();
  assert.equal(chartDisplayTitle({title:'Overjoyed [678STgx-Esw]'}, {title:'Overjoyed',artist:'Stevie Wonder'}),'Overjoyed — Stevie Wonder');
  assert.equal(chartDisplayTitle({title:'My arrangement'}, {title:'Overjoyed',artist:'Stevie Wonder'}),'My arrangement');
  assert.equal(chartDisplayTitle({title:'Song [abcdefghijk]'}),'Song');
});

test('short manual notes and notes entered on legacy bars remain visible without fake confidence',()=>{
  const a=api(),chart=fixture(),bar=chart.bars[0];delete bar.bass_events;
  a.setTranscriptionCorrection(chart,bar,2,'bass',[{start:.2,end:.24,midi:38}]);
  const view=loadScript('src/renderer/bass-view.js',['bassChartNotes','bassRhythm'],{...a,PITCH_NAMES:[],BassTuning});
  const notes=view.bassChartNotes(chart,4)[0],model=view.bassRhythm(notes,bar,2,chart);
  assert.equal(notes[0].midi,38);assert.ok(model.events.some(e=>e.midi===38));
  assert.equal(notes[0].confidence,undefined);assert.equal(a.verifyTranscription(chart,bar,2,'bass',true),true);
});

test('editing an unchanged clipped sustain preserves attack identity and cross-bar ties',()=>{
  const a=api(),chart=fixture();chart.bars=[{start:0,bass_events:[{start:0,end:1,midi:36,attack_start:0}]},
    {start:1,bass_events:[{start:1,end:2,midi:36,attack_start:0}]}];
  a.setTranscriptionCorrection(chart,chart.bars[1],2,'bass',[{start:1,end:2,midi:36}]);
  const view=loadScript('src/renderer/bass-view.js',['bassChartNotes'],{...a,BassTuning});
  const notes=view.bassChartNotes(chart,4);
  assert.equal(notes[0][0].continuesToNext,true);assert.equal(notes[1][0].continuesFromPrevious,true);
});

test('manual provenance survives merging a tiny continuation with an earlier raw sustain',()=>{
  const a=api(),chart=fixture();chart.bars=[{start:0,bass_events:[{start:0,end:1,midi:36,confidence:.99,attack_start:0}]},
    {start:1,bass_events:[{start:1,end:1.02,midi:36,confidence:.99,attack_start:0}]}];
  a.setTranscriptionCorrection(chart,chart.bars[1],2,'bass',[{start:1,end:1.02,midi:36}]);
  const view=loadScript('src/renderer/bass-view.js',['bassChartNotes','bassRhythm'],{...a,BassTuning});
  const notes=view.bassChartNotes(chart,4)[1];
  assert.equal(notes[0].manual,true);assert.ok(view.bassRhythm(notes,chart.bars[1],2,chart).events.some(e=>e.midi===36));
  delete chart.bars[0].bass_events[0].attack_start;delete chart.bars[1].bass_events[0].attack_start;
  a.resetTranscriptionCorrection(chart,chart.bars[1],2,'bass');
  a.setTranscriptionCorrection(chart,chart.bars[1],2,'bass',[{start:1,end:1.02,midi:36}]);
  const legacy=view.bassChartNotes(chart,4);
  assert.equal(legacy[0][0].continuesToNext,true);assert.equal(legacy[1][0].continuesFromPrevious,true);
});

test('review pitch input accepts octave names, accidentals and MIDI numbers',()=>{
  const {parseReviewPitch}=api();
  for(const [name,midi]of [['C2',36],['Db2',37],['C♯2',37],['Bb1',34],['38',38]])assert.equal(parseReviewPitch(name),midi);
  assert.ok(Number.isNaN(parseReviewPitch('cat')));
});

test('editing a neighbouring hit invalidates verification of a snapped downbeat',()=>{
  const a=api(),chart=fixture();chart.duration=4;chart.bars.push({start:2});
  chart.drums.events=[{time:1.99,instrument:'snare',score:.9}];
  a.verifyTranscription(chart,chart.bars[1],4,'drums',true);
  assert.equal(a.transcriptionReviewStatus(chart,chart.bars[1],4,'drums'),'Verified');
  a.setTranscriptionCorrection(chart,chart.bars[0],2,'drums',[{time:1.99,instrument:'kick'}]);
  assert.equal(a.transcriptionReviewStatus(chart,chart.bars[1],4,'drums'),'Needs review');
});

test('reset restores captured chords at the current transposition and refuses obsolete bar bounds',()=>{
  const a=api(),chart=fixture(),bar=chart.bars[0];
  a.setTranscriptionCorrection(chart,bar,2,'chords',[{start:0,end:2,chord:'F'}]);
  chart.key_offset=2;transpose.transposeBarChordFields(bar,2);
  a.resetTranscriptionCorrection(chart,bar,2,'chords');
  assert.equal(bar.chord_events[0].chord,'D');assert.equal(bar.chord,'D');
  a.setTranscriptionCorrection(chart,bar,2,'chords',[{start:0,end:2,chord:'G'}]);
  bar.start=.1;assert.throws(()=>a.resetTranscriptionCorrection(chart,bar,2,'chords'),/timing changed/);
  assert.equal(bar.chord_events[0].chord,'G');
});

function listenFixture(onPlay) {
  const players=[],notices=[];let frame;
  class FakeAudio {
    constructor(url){this.src=url;this.events={};this.paused=true;this.currentTime=0;this.duration=10;players.push(this);}
    pause(){this.paused=true;}
    async play(){this.paused=false;await onPlay?.(this);}
    addEventListener(name,fn){this.events[name]=fn;}
  }
  const chart={bars:[{start:1}],melody:{source:'vocals_lead'},stems:{ok:true,stems:[
    {name:'bass',path:'missing',url:'stale-bass',exists:false},{name:'bass',path:'live',url:'live-bass'},
    {name:'vocals',path:'mix',url:'combined'}],extra_stems:[{name:'vocals_lead',path:'lead',url:'lead-vocal'}]}};
  const state={chart,audio:{url:'full-mix'},masterVolume:.7,playbackRate:1};
  const StemManifest=require('../../src/renderer/stem-manifest.js');
  const api=loadScript('src/renderer/transcription-review.js',['listenTranscriptionBar','stopTranscriptionListen','applyTranscriptionListenSettings'],{
    state,StemManifest,Audio:FakeAudio,elements:{audioPlayer:{pause(){}}},pauseStems(){},stopStudyPlayback(){},stopMetronome(){},
    setStatus:s=>notices.push(s),requestAnimationFrame(fn){frame=fn;return 1;},cancelAnimationFrame(){}
  });
  return {...api,state,chart,players,notices,tick:()=>frame()};
}
test('transcription audition uses playable duplicate and exact analyzed lead source',async()=>{
  const f=listenFixture();
  await f.listenTranscriptionBar(f.chart,f.chart.bars[0],2,'bass');
  assert.equal(f.players[0].src,'live-bass');
  await f.listenTranscriptionBar(f.chart,f.chart.bars[0],2,'melody');
  assert.equal(f.players[1].src,'lead-vocal');
  assert.equal(f.players[0].paused,true);
});
test('transcription audition refuses missing lead and stops when its source take changes',async()=>{
  const f=listenFixture();
  await f.listenTranscriptionBar(f.chart,f.chart.bars[0],2,'melody');
  f.chart.stems.extra_stems[0]={name:'vocals_lead',path:'new',url:'new-lead'};
  f.players[0].events.timeupdate();
  assert.equal(f.players[0].paused,true);
  f.chart.stems.extra_stems=[];
  await f.listenTranscriptionBar(f.chart,f.chart.bars[0],2,'melody');
  assert.equal(f.players.length,1);assert.match(f.notices.at(-1),/unavailable/);
});
test('transcription audition stops if the same location gets a new vocal take', async () => {
  const f = listenFixture();
  const lead = f.chart.stems.extra_stems[0];
  lead.content_sha256 = 'a'.repeat(64);
  await f.listenTranscriptionBar(f.chart, f.chart.bars[0], 2, 'melody');
  lead.content_sha256 = 'b'.repeat(64);
  f.players[0].events.timeupdate();
  assert.equal(f.players[0].paused, true);
  assert.match(f.notices.at(-1), /take changed/);
});
test('main volume and rate changes affect the active transcription audition',async()=>{
  const f=listenFixture();
  await f.listenTranscriptionBar(f.chart,f.chart.bars[0],2,'full_mix');
  f.state.masterVolume=.1;f.state.playbackRate=.75;f.applyTranscriptionListenSettings();
  assert.equal(f.players[0].volume,.1);assert.equal(f.players[0].playbackRate,.75);
});
test('review audition silently rejects a source that plays at the wrong unseekable position',async()=>{
  const f=listenFixture(p=>{assert.equal(p.muted,true);p.currentTime=0;p.seekable={length:0};});
  await f.listenTranscriptionBar(f.chart,f.chart.bars[0],2,'full_mix');
  assert.equal(f.players[0].paused,true);assert.match(f.notices.at(-1),/cannot seek/);
});
test('review audition waits for final positioning and never resumes a cancelled or superseded request',async()=>{
  const observations=[];let first=true,release;
  const f=listenFixture(async p=>{observations.push({muted:p.muted,time:p.currentTime});if(first){first=false;await new Promise(r=>release=r);}});
  const pending=f.listenTranscriptionBar(f.chart,f.chart.bars[0],2,'bass');
  f.stopTranscriptionListen();
  await f.listenTranscriptionBar(f.chart,f.chart.bars[0],2,'full_mix');
  release();await pending;
  assert.ok(observations.every(x=>x.muted));assert.ok(f.players[0].paused);assert.equal(f.players[1].muted,false);
  assert.equal(f.players[1].currentTime,1);
  await f.listenTranscriptionBar({bars:[{start:1}]},{start:1},2,'bass');
  assert.equal(f.players[1].paused,false,'stale review must not cancel current audition');
});
test('starting main transport stops both study and review auditions but ignores queued play after pause',()=>{
 const vm=require('node:vm'),fs=require('node:fs');
 const script=fs.readFileSync(require('node:path').join(__dirname,'../../src/renderer/renderer.js'),'utf8');
 const from=script.indexOf('elements.audioPlayer.addEventListener("play",');
 const to=script.indexOf('elements.audioPlayer.addEventListener("loadedmetadata",',from);
 let play,stops=0,reviews=0;
 const audioPlayer={paused:false,addEventListener(_,fn){play=fn;}};
 vm.runInNewContext(script.slice(from,to),{elements:{audioPlayer},stopTranscriptionListen(){reviews++;},stopStudyPlayback(){stops++;},
   updateActiveBarFromPlayback(){},updatePlayhead(){},startMetronome(){},isSourcePlaybackMode:()=>false,playStems(){}});
 play();assert.equal(stops,1);assert.equal(reviews,1);
 audioPlayer.paused=true;play();assert.equal(stops,1);assert.equal(reviews,1);
});
test('removing a neighboring bass sustain invalidates the previously verified outgoing tie',()=>{
 const a=api(),c={duration:4,bars:[{start:0,bass_events:[{start:1,end:2,midi:40,attack_start:1}]},
   {start:2,bass_events:[{start:2,end:3,midi:40,attack_start:1}]}]};
 assert.equal(a.verifyTranscription(c,c.bars[0],2,'bass',true),true);
 assert.equal(a.transcriptionReviewStatus(c,c.bars[0],2,'bass'),'Verified');
 a.setTranscriptionCorrection(c,c.bars[1],4,'bass',[]);
 assert.equal(a.transcriptionReviewStatus(c,c.bars[0],2,'bass'),'Needs review');
});

test('chord reset restores all detector summary fields and clears stale fields',()=>{
 const a=api(),chart=fixture(),bar=chart.bars[0];
 bar.chord_events[0].debug={original:true};bar.chord_events[0].alternatives=[{chord:'Am'}];
 a.captureDetectedChords(bar,2);
 bar.chord_events=[{start:0,end:2,chord:'F'}];bar.debug={stale:true};bar.bass_reference={note:'F'};
 a.resetTranscriptionCorrection(chart,bar,2,'chords');
 assert.deepEqual(plain(bar.debug),{original:true});assert.deepEqual(plain(bar.alternatives),[{chord:'Am'}]);assert.equal(bar.bass_reference,undefined);
});

test('reviewed imported bass notes can retain a valid pitch outside the detector range',()=>{
  const a=api(),chart=fixture(),bar=chart.bars[0];
  bar.bass_events=[{start:.1,end:.8,midi:70,attack_start:.1},{start:1,end:1.8,midi:20,attack_start:1}];
  const raw=JSON.stringify(bar.bass_events);
  a.setTranscriptionCorrection(chart,bar,2,'bass',[
    {start:.1,end:.9,midi:70},{start:1,end:1.9,midi:20}
  ]);
  const notes=a.effectiveTranscriptionEvents(chart,bar,2,'bass');
  assert.deepEqual(plain(notes).map(({start,end,midi})=>[start,end,midi]),[[.1,.9,70],[1,1.9,20]]);
  assert.equal(JSON.stringify(bar.bass_events),raw);
  for(const midi of [-1,128,70.5,null,true,'',undefined])assert.throws(()=>a.setTranscriptionCorrection(chart,bar,2,'bass',[{start:0,end:1,midi}]),/Bass pitches/);
  assert.deepEqual(plain(a.effectiveTranscriptionEvents(chart,bar,2,'bass')),plain(notes));
});

test('missing or boolean pitch values cannot become MIDI zero or one in vocal reviews',()=>{
  const a=api(),chart=fixture(),bar=chart.bars[0];
  chart.melody={ok:true,events:[{start:.2,end:1,midi:60}]};
  const saved=JSON.stringify(chart);
  for(const midi of [null,true,false,'',undefined])assert.throws(()=>a.setTranscriptionCorrection(chart,bar,2,'melody',[{start:.2,end:1,midi}]),/Vocal pitches/);
  assert.equal(JSON.stringify(chart),saved);
});

test('review audition reports truncated source after a revised duration or an unexpectedly early EOF, not after a valid rounded end',async()=>{
 for(const mode of ['duration','ended','rounded','late']){
  const f=listenFixture();await f.listenTranscriptionBar(f.chart,f.chart.bars[0],2,'bass');const p=f.players[0];
  if(mode==='late')f.stopTranscriptionListen();
  p.currentTime=mode==='rounded'?1.999:1.6;p.duration=mode==='duration'?1.7:10;
  if(mode==='duration')p.events.durationchange?.();else p.events.ended?.();
  assert.ok(p.paused);
  if(['duration','ended'].includes(mode))assert.match(f.notices.at(-1)||'',/does not cover|ended before/);
  else assert.equal(f.notices.length,0);
 }
});

test('optional model transcription audition uses the receipt-bound full recording instead of unrelated stems',async()=>{
 for(const kind of ['melody','drums','bass']){
  const env=listenFixture(),hash='a'.repeat(64);
  env.state.audio.content_sha256=hash;env.state.audio.path='original.wav';
  env.chart.stems.stems.push({name:'drums',path:'other-drum-stem',url:'wrong-drum-stem'});
  if(kind==='bass')env.chart.bass_transcription={source:'full mix',engine:'dettato',source_content_sha256:hash};
  else env.chart[kind]={ok:true,source:'full mix',model:kind==='melody'?'sheetsage2-refined':'dettato',source_content_sha256:hash};
  await env.listenTranscriptionBar(env.chart,env.chart.bars[0],2,kind);
  assert.equal(env.players[0]?.src,'full-mix',kind);
  env.state.audio.content_sha256='b'.repeat(64);
  env.players[0].events.timeupdate();
  assert.equal(env.players[0].paused,true,kind);
  await env.listenTranscriptionBar(env.chart,env.chart.bars[0],2,kind);
  assert.equal(env.players.length,1,kind);
  assert.match(env.notices.at(-1),/original|receipt|unverified/i);
  env.state.audio={url:'relinked-mix',path:'new-location.wav',content_sha256:hash,exists:true};
  await env.listenTranscriptionBar(env.chart,env.chart.bars[0],2,kind);
  assert.equal(env.players[1]?.src,'relinked-mix',kind);
  env.stopTranscriptionListen();
 }
});

test('model receipt unavailable or malformed never falls back to a cached stem',async()=>{
 for(const kind of ['bass','drums','melody']){
  const env=listenFixture(),digest='a'.repeat(64);
  const track={source:'full mix',model:'dettato',source_content_sha256:digest};
  if(kind==='bass')env.chart.bass_transcription=track;else env.chart[kind]=track;
  // No verified original receipt and a usable duplicate stem must still fail.
  env.chart.stems.stems.push({name:'drums',path:'other',url:'unrelated'});
  env.chart.structure={analysis:{source_hash:digest}}; // Saved evidence alone is not current proof.
  await env.listenTranscriptionBar(env.chart,env.chart.bars[0],2,kind);
  assert.equal(env.players.length,0,kind);
  env.state.audio.content_sha256=digest;
  track.source_content_sha256='malformed';
  await env.listenTranscriptionBar(env.chart,env.chart.bars[0],2,kind);
  assert.equal(env.players.length,0,kind);
  track.source_content_sha256=digest;track.stale=true;
  await env.listenTranscriptionBar(env.chart,env.chart.bars[0],2,kind);
  assert.equal(env.players.length,0,kind);
 }
});

test('optional model verification requires a current original media receipt and permits removing prior verification',()=>{
 for(const kind of ['bass','drums','melody']){
  const digest='a'.repeat(64),track={ok:true,source:'full mix',model:'dettato',source_content_sha256:digest};
  const chart={duration:2,structure:{analysis:{source_hash:digest}},bars:[{start:0,bass_events:[{start:0,end:.5,midi:36}]}],
   drums:{...track,events:[{time:.25,instrument:'kick'}]},melody:{...track,events:[{start:0,end:.5,midi:60}]},bass_transcription:track};
  const state={audio:{url:'mix',exists:true}},a=api(state),bar=chart.bars[0];
  assert.equal(a.verifyTranscription(chart,bar,2,kind,true),false,kind);
  assert.equal(bar.transcription_review,undefined,kind);
  assert.equal(a.transcriptionVerificationIntent(chart,bar,2,kind,'Unverified').blocked,true,kind);
  state.audio.content_sha256=digest;
  assert.equal(a.verifyTranscription(chart,bar,2,kind,true),true,kind);
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,kind),'Verified',kind);
  const oldBasis=bar.transcription_review[kind].basis;
  state.audio.content_sha256='b'.repeat(64);
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,kind),'Needs review',kind);
  assert.equal(a.verifyTranscription(chart,bar,2,kind,true),false,kind);
  const intent=a.transcriptionVerificationIntent(chart,bar,2,kind,'Needs review');
  assert.equal(intent.verified,false,kind);assert.equal(intent.blocked,false,kind);
  assert.equal(a.verifyTranscription(chart,bar,2,kind,false),true,kind);
  assert.equal(bar.transcription_review[kind].verified,null,kind);
  assert.equal(bar.transcription_review[kind].basis,oldBasis,kind);
  state.audio.content_sha256=digest;
  assert.equal(a.verifyTranscription(chart,bar,2,kind,true),true,kind);
 }
});

test('optional model verification basis invalidates identical notes from a different full-mix receipt',()=>{
 const digest='a'.repeat(64),replacement='b'.repeat(64),state={audio:{url:'mix',content_sha256:digest,exists:true}},a=api(state);
 const track={ok:true,source:'full mix',model:'dettato',source_content_sha256:digest};
 for(const kind of ['bass','drums','melody']){
  state.audio.content_sha256=digest;
  const chart={duration:2,source_path:'same.wav',bars:[{start:0,bass_events:[{start:0,end:.5,midi:36}]}],
   drums:{...track,events:[{time:.25,instrument:'kick'}]},melody:{...track,events:[{start:0,end:.5,midi:60}]},bass_transcription:{...track}};
  const bar=chart.bars[0];assert.equal(a.verifyTranscription(chart,bar,2,kind,true),true);
  const oldBasis=bar.transcription_review[kind].basis;
  const selected=kind==='bass'?chart.bass_transcription:chart[kind];
  selected.source_content_sha256=replacement;state.audio.content_sha256=replacement;
  assert.notEqual(a.transcriptionBasis(chart,bar,2,kind),oldBasis);
  assert.equal(a.transcriptionReviewStatus(chart,bar,2,kind),'Needs review');
 }
});

test('renderTranscriptionReview invalidates cached signature when audio verification state or bass/drum events change',()=>{
 const makeEl=tag=>({tagName:tag,className:'',textContent:'',value:'',disabled:false,checked:false,children:[],dataset:{},append(...c){this.children.push(...c);},replaceChildren(){this.children=[];},addEventListener(){},setAttribute(){}});
 const summary=makeEl('summary'),body=makeEl('div');
 const panel={hidden:true,querySelector:s=>s==='summary'?summary:body};
 const state={selectedIndex:0,chartRenderer:'bass',audio:{url:'mix',exists:true,sourceMismatch:false},chart:{duration:2,bars:[{start:0,bass_events:[{start:0,end:.5,midi:36}]}]}};
 const ctx=loadScript('src/renderer/transcription-review.js',['renderTranscriptionReview'],{
  state,hasChart:()=>true,barEndTime:()=>2,bassPitchLabel:m=>`M${m}`,
  document:{getElementById:id=>id==='transcriptionReview'?panel:null,createElement:makeEl}
 });
 ctx.renderTranscriptionReview();
 const sig1=panel._signature;
 assert.ok(typeof sig1==='string'&&sig1.length>0);
 state.audio.exists=false;
 ctx.renderTranscriptionReview();
 assert.notEqual(panel._signature,sig1);
 const sig2=panel._signature;
 state.audio.exists=true;state.audio.sourceMismatch=true;
 ctx.renderTranscriptionReview();
 assert.notEqual(panel._signature,sig2);
});

test('review can retain a performed bass double stop and edit one pitch without deleting the other',()=>{
 const a=api(),chart=fixture(),bar=chart.bars[0];
 bar.bass_events=[{start:.1,end:1.5,midi:40,attack_start:.1},{start:.4,end:1.8,midi:47,attack_start:.4}];
 const detector=JSON.stringify(bar.bass_events);
 a.setTranscriptionCorrection(chart,bar,2,'bass',[
  {start:.1,end:1.5,midi:40},{start:.4,end:1.8,midi:48}
 ]);
 assert.equal(JSON.stringify(bar.bass_events),detector);
 assert.deepEqual(plain(a.effectiveTranscriptionEvents(chart,bar,2,'bass').map(n=>[n.start,n.end,n.midi])),[[.1,1.5,40],[.4,1.8,48]]);
 assert.deepEqual(plain(a.reviewedBassTrack(chart).map(n=>[n.start,n.end,n.midi])),[[.1,1.5,40],[.4,1.8,48]]);
 assert.equal(a.verifyTranscription(chart,bar,2,'bass',true),true);
 assert.equal(a.transcriptionReviewStatus(chart,bar,2,'bass'),'Verified');
});
test('same-pitch bass overlap is still rejected; distinct-pitch touching and reattack stay separate',()=>{
 const a=api(),chart=fixture(),bar=chart.bars[0];
 assert.throws(()=>a.setTranscriptionCorrection(chart,bar,2,'bass',[{start:0,end:1,midi:40},{start:.5,end:2,midi:40}]));
 a.setTranscriptionCorrection(chart,bar,2,'bass',[{start:0,end:1,midi:40},{start:.5,end:1.5,midi:47},{start:1,end:2,midi:40}]);
 assert.equal(a.effectiveTranscriptionEvents(chart,bar,2,'bass').length,3);
 assert.throws(()=>a.setTranscriptionCorrection(chart,bar,2,'melody',[{start:0,end:1,midi:60},{start:.5,end:2,midi:64}]));
});

test('dettato edits retain separate cross-bar attacks in reviewed MIDI and MusicXML',()=>{
  const review=loadScript('src/renderer/transcription-review.js',
    ['setTranscriptionCorrection','transcriptionBasis','reviewedMelodyTrack']);
  const {midiExportData,reviewedMusicxmlChart}=loadScript('src/renderer/actions.js',
    ['midiExportData','reviewedMusicxmlChart'],review);
  const chart={duration:6,bars:[{start:0},{start:2},{start:4}],melody:{ok:true,model:'dettato',
    source:'full mix',events:[{start:.5,end:5,midi:60},{start:1,end:5,midi:67}]}};
  const before=JSON.stringify(chart.melody);
  const apply=events=>review.setTranscriptionCorrection(chart,chart.bars[1],4,'melody',events);
  apply([{start:2,end:4,midi:67},{start:2,end:3,midi:60}]);
  const expected=[{start:.5,end:3,midi:60},{start:1,end:5,midi:67},{start:4,end:5,midi:60}];
  assert.deepEqual(plain(midiExportData(chart,'melody-reviewed').melody.events),expected);
  assert.deepEqual(plain(reviewedMusicxmlChart(chart,'lead-sheet').melody.events),expected);
  assert.throws(()=>apply([{start:2,end:4,midi:67},{start:2.5,end:3,midi:67}]),/same pitch/);
  assert.equal(JSON.stringify(chart.melody),before);
  assert.deepEqual(plain(midiExportData(chart,'melody').melody.events),chart.melody.events);
});

test('a stale listen button cannot interrupt playback with a removed or retimed interval',async()=>{
  const f=listenFixture(),bar=f.chart.bars[0];
  f.chart.bars.push({start:2});
  await f.listenTranscriptionBar(f.chart,bar,2);
  await f.listenTranscriptionBar(f.chart,{start:1},2);
  await f.listenTranscriptionBar(f.chart,bar,3);
  assert.equal(f.players.length,1);
  assert.equal(f.players[0].paused,false);
});

test('a delayed bar audition cannot release audio after its displayed measure boundaries change',async()=>{
  let release;
  const f=listenFixture(async p=>{if(!release)await new Promise(r=>release=r);});
  const pending=f.listenTranscriptionBar(f.chart,f.chart.bars[0],2,'full_mix');
  f.chart.bars[0].start=1.5;
  release();await pending;
  assert.equal(f.players[0].paused,true);
  assert.equal(f.players[0].muted,true);
  assert.match(f.notices.at(-1),/bar.*changed/i);
});

test('active reviewed audition stops if the next boundary moves or its selected bar is removed',async()=>{
  for(const change of ['next','remove']){
    const f=listenFixture();
    const bar=f.chart.bars[0];
    f.chart.bars.push({start:2});
    await f.listenTranscriptionBar(f.chart,bar,2,'bass');
    assert.equal(f.players[0].paused,false);
    if(change==='next')f.chart.bars[1].start=2.5;
    else f.chart.bars.splice(0,1);
    f.players[0].events.timeupdate();
    assert.equal(f.players[0].paused,true);
    assert.match(f.notices.at(-1),/bar.*changed/i);
  }
});

test('retaining either of two same-pitch clipped tails preserves the exact original attack',()=>{
  for(const kind of ['bass','melody']){
    for(const [end,attack] of [[2.75,.5],[3.25,1.5]]){
      const a=api(),original=[{start:.5,end:2.75,midi:40},{start:1.5,end:3.25,midi:40}];
      const chart={duration:4,bars:[{start:0},{start:2}]};
      if(kind==='bass')chart.bars[0].bass_events=original;
      else chart.melody={ok:true,model:'dettato',source:'full mix',events:original};
      const detector=JSON.stringify(original);
      a.setTranscriptionCorrection(chart,chart.bars[1],4,kind,[{start:2,end,midi:40}]);
      const [retained]=a.effectiveTranscriptionEvents(chart,chart.bars[1],4,kind);
      assert.equal(retained.attack_start,attack,kind+' retained end '+end);
      assert.equal(JSON.stringify(original),detector);
    }
  }
});

test('removing a row and shortening the other clipped tail keeps its source in reviewed exports',()=>{
  const nodes=[];
  const element=tag=>{
    const node={tag,children:[],append(...children){this.children.push(...children);},
      replaceChildren(){this.children=[];},setAttribute(){},
      querySelectorAll(){return this.children.flatMap(label=>label.children.filter(n=>n.tag==='input'));}};
    nodes.push(node);
    return node;
  };
  const panel={querySelector:element};
  const state={selectedIndex:1};
  const review=loadScript('src/renderer/transcription-review.js',
    ['renderTranscriptionReview','transcriptionBasis','effectiveTranscriptionEvents','reviewedMelodyTrack'],{
      state,barEndTime:()=>4,bassPitchLabel:String,renderBars(){},renderTimeline(){},updateRowState(){},
      document:{getElementById:()=>panel,createElement:element}
    });
  const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],review);
  for(const kind of ['bass','melody'])for(const release of [3,2.75]){
    nodes.length=0;
    const raw=[{start:.5,end:2.75,midi:40},{start:1.5,end:3.25,midi:40}];
    const chart={duration:4,bars:[{start:0},{start:2}]};
    if(kind==='bass'){
      chart.bars[0].bass_events=raw;
      chart.bass_transcription={engine:'dettato'};
    }else chart.melody={ok:true,model:'dettato',events:raw};
    state.chart=chart;
    state.reviewKind=kind;
    review.renderTranscriptionReview();
    const rows=nodes.find(n=>n.className==='transcription-edit-rows');
    assert.deepEqual(rows.children.map(row=>row.children.find(n=>n.tag==='small').textContent),['From 0.500s','From 1.500s']);
    rows.children.shift();
    rows.children[0].querySelectorAll().find(n=>n.name==='end').value=release;
    nodes.find(n=>n.tag==='form').onsubmit({preventDefault(){}});
    const edited=midiExportData(chart,kind+'-reviewed');
    const notes=kind==='bass'?edited.bars.flatMap(b=>b.bass_events):edited.melody.events;
    assert.deepEqual(plain(notes.map(n=>[n.start,n.end])),[[.5,2],[1.5,release]],kind);
    assert.deepEqual(raw.map(n=>n.end),[2.75,3.25]);
  }
});
