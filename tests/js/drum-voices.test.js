const test=require('node:test'),assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
const alpha=require('../../src/renderer/vendor/alphatab/alphaTab.min.js');
const {createScore}=require('../../src/renderer/alphatab-score.js');
const bass=loadScript('src/renderer/bass-view.js',['bassRhythm']);
const {drumRhythm}=loadScript('src/renderer/drum-view.js',['drumRhythm'],bass);
function convert(times,beats=4,pickup=false){
  const hits=times.map(([time,instrument])=>({time,instrument}));
  const bar={start:0,time_signature:'4/4',...(pickup?{pickup_beats:beats}:{})};
  const model=drumRhythm(hits,bar,beats/2,{time_signature:'4/4'});
  const before=JSON.stringify(model);
  const result=createScore(alpha,{kind:'drums',chart:{time_signature:'4/4'},measures:[{bar,model,start:0,end:beats/2,chords:[]}]});
  assert.equal(JSON.stringify(model),before);
  return {model,...result,voices:result.score.tracks[0].staves[0].bars[0].voices};
}
test('separate feet from hands; retain the shared pulse grid, original times and every hit',()=>{
  const times=[[0,'hihat'],[.012,'kick'],[.125,'hihat'],[.25,'snare'],[.5,'kick'],[.50,'hihat'],[.76,'tom'],[1,'cymbal']];
  const {model,voices,audit}=convert(times);
  assert.equal(voices.length,2);
  const arts=v=>v.beats.flatMap(b=>b.notes.map(n=>n.percussionArticulation));
  assert.deepEqual(arts(voices[0]),[42,42,38,42,47,49]);
  assert.deepEqual(arts(voices[1]),[36,36]);
  for(const v of voices) assert.equal(v.beats.reduce((x,b)=>x+b.playbackDuration,0),3840);
  assert.ok(voices[1].beats.length<voices[0].beats.length,'do not engrave the hi-hat subdivisions as kick rests');
  const signature=h=>h.time+'/'+h.instrument;
  const actual=audit.flatMap(e=>e.source.hits.map(h=>[signature(h),e.beat.playbackStart]));
  const expected=model.events.flatMap(e=>e.hits.map(h=>[signature(h),e.offset*960]));
  assert.deepEqual(Array.from(actual).sort(),Array.from(expected,row=>Array.from(row)).sort());
  assert.ok(audit.every((e,i)=>!i||e.beat.playbackStart>=audit[i-1].beat.playbackStart));
});
test('preserve triplets and the pickup duration in both voices; omit redundant silent voices',()=>{
  const {voices,score}=convert([[0,'kick'],[0,'snare'],[1/6,'tom'],[1/3,'hihat']],2,true);
  assert.equal(voices.length,2);assert.equal(score.masterBars[0].isAnacrusis,true);
  for(const v of voices)assert.equal(v.beats.reduce((x,b)=>x+b.playbackDuration,0),1920);
  assert.deepEqual(voices[0].beats.filter(b=>b.notes.length).map(b=>b.playbackStart),[0,320,640]);
  for(const events of [[],[[0,'kick']],[[0,'snare']]])assert.equal(convert(events).voices.length,1);
});

test('alphaTab can finish across hands-only, mixed, silent, and feet-only adjacent bars',()=>{
  const measures=[['snare'],['kick','snare'],[],['kick']].map((kinds,i)=>{
    const bar={start:i*2},hits=kinds.map(instrument=>({instrument,time:i*2}));
    return {bar,model:drumRhythm(hits,bar,bar.start+2,{time_signature:'4/4'}),start:bar.start,end:bar.start+2,chords:[]};
  });
  const {score}=createScore(alpha,{kind:'drums',measures});
  assert.deepEqual(score.tracks[0].staves[0].bars.map(b=>b.voices.length),[2,2,2,2]);
});

test('cursor follows subdivided hands over a still-playing long kick',()=>{
  const {activeEntryAtTick}=require('../../src/renderer/alphatab-score.js');
  const {audit}=convert([[0,'kick'],[0,'hihat'],[.125,'hihat'],[.25,'snare']]);
  assert.equal(activeEntryAtTick(audit,-1),null);
  assert.equal(activeEntryAtTick(audit,300).beat.absolutePlaybackStart,240);
  assert.equal(activeEntryAtTick(audit,600).beat.absolutePlaybackStart,480);
  assert.equal(activeEntryAtTick(audit,3840),null);
});
