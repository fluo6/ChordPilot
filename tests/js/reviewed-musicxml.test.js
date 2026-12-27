const test=require('node:test'),assert=require('node:assert/strict');
const {loadScript,plain}=require('./helpers/load-script');
function fixture(mode,web=false) {
 const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','effectiveTranscriptionEvents','reviewedDrumTrack','reviewedMelodyTrack']);
 const chart={title:'synthetic practice',tempo:120,time_signature:'4/4',key:'D',key_offset:2,duration:4,beat_times:[0,.5,1,1.5,2,2.5,3,3.5],
  bars:[{start:0,chord:'D',bass_events:[{start:.1,end:1,midi:36}]},{start:2,chord:'G',bass_events:[]}],
  melody:{ok:true,events:[{start:.2,end:.8,midi:60}]},drums:{ok:true,events:[{time:.3,instrument:'kick',score:.8}]}};
 const bar=chart.bars[0];
 review.setTranscriptionCorrection(chart,bar,2,'bass',[{start:.1,end:.9,midi:38},{start:.3,end:1,midi:45}]);
 review.setTranscriptionCorrection(chart,bar,2,'melody',[{start:.2,end:.7,midi:62}]);
 review.setTranscriptionCorrection(chart,bar,2,'drums',[{time:.3,instrument:'snare'}]);
 const calls=[],errors=[];
 const api=loadScript('src/renderer/actions.js',['exportChart'],{...review,state:{chart},hasChart:()=>true,syncMetaToState(){},setStatus(){},
  showErrorDialog:(_,e)=>errors.push(e),beginLoading:()=>()=>{},document:{getElementById:()=>({value:mode})},
  window:{chordPilot:{isWebRuntime:web,exportChart:async(...args)=>{calls.push(args);return {path:'score.xml'};}}}});
 return {chart,calls,errors,api};
}
for(const web of [false,true])for(const mode of ['lead-sheet-reviewed','full-score-reviewed']){
 test(`${web?'web':'desktop'} ${mode} exports corrected pitched notes and only the requested tracks`,async()=>{
  const f=fixture(mode,web),original=JSON.stringify(f.chart);await f.api.exportChart('musicxml');
  assert.deepEqual(f.errors,[]);assert.equal(f.calls.length,1);
  const [score,format,...args]=f.calls[0];
  assert.equal(format,'musicxml');assert.equal(args.at(-1),mode.replace('-reviewed',''));
  assert.equal(score.key_offset,2);assert.deepEqual(score.beat_times,f.chart.beat_times);
  assert.deepEqual(plain(score.melody.events),[{start:.2,end:.7,midi:62}]);
  if(mode.startsWith('full')){
   assert.deepEqual(plain(score.bars[0].bass_events.map(n=>[n.start,n.end,n.midi])),[[.1,.9,38],[.3,1,45]]);
   assert.deepEqual(plain(score.drums.events),[{time:.3,instrument:'snare'}]);
  }
  assert.equal(JSON.stringify(f.chart),original);
 });
}
test('stale edits block reviewed XML but detected and legacy routes remain unchanged',async()=>{
 const f=fixture('full-score-reviewed');f.chart.bars[1].start=1.9;
 await f.api.exportChart('musicxml');assert.equal(f.calls.length,0);assert.match(f.errors[0],/stale bass edits/);
 for(const mode of ['chords','lead-sheet','full-score']){
  const q=fixture(mode);await q.api.exportChart('musicxml');
  assert.equal(q.calls[0][0],q.chart);assert.deepEqual(q.errors,[]);
  if(mode!=='chords')assert.equal(q.calls[0].at(-1),mode);
 }
});
