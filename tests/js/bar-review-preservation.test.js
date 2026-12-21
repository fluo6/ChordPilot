const assert=require('node:assert/strict'),test=require('node:test');
const {loadScript,plain}=require('./helpers/load-script');
const transpose=loadScript('src/renderer/transpose.js',['transposeBarChordFields'],{PITCH_NAMES:['C','C#','D','Eb','E','F','F#','G','Ab','A','Bb','B'],ENHARMONIC_TO_PITCH:{DB:'C#','D#':'Eb',GB:'F#','G#':'Ab','A#':'Bb'}});
const review=loadScript('src/renderer/transcription-review.js',['transcriptionBasis','transcriptionRawEvents','setTranscriptionCorrection','reviewedMelodyTrack','resetTranscriptionCorrection'],transpose);
const events=loadScript('src/renderer/chord-events.js',['barChordEvents','summarizeChordEvents','splitEventsAtBoundary']);
function fixture(){
 const chart={duration:4,melody:{ok:true,events:[{start:.2,end:.5,midi:60}]},bars:[{start:0,chord:'C',chord_events:[{start:0,end:2,chord:'C'}]},{start:2,chord:'G',chord_events:[{start:2,end:4,chord:'G'}]}]}, state={chart,selectedIndex:0,activeIndex:0};
 const globals={state,...transpose,...review,...events,cloneBar:b=>JSON.parse(JSON.stringify(b)),renumberBars(){},renderBars(){},setStatus(){},hasChart:()=>true,barEndTime:i=>chart.bars[i+1]?.start??chart.duration,getSelectedBar:()=>chart.bars[state.selectedIndex],syncBarChordSummary:b=>{b.chord=events.summarizeChordEvents(b.chord_events)?.chord}};
 const actions=loadScript('src/renderer/actions.js',['captureMeasureEvidence','restoreMeasureEvidence','restoreChordMeasureEvidence','mergeBar','splitBar','deleteBar'],globals);
 const bars=loadScript('src/renderer/bars.js',['updateBarStart'],{...globals,...actions});
 return {chart,state,...actions,...bars};
}
test('moving first bar cannot silently revert a reviewed pickup note to detector pitch',()=>{
 const {chart,updateBarStart}=fixture();
 review.setTranscriptionCorrection(chart,chart.bars[0],2,'melody',[{start:.2,end:.5,midi:65}]);
 assert.deepEqual(plain(review.reviewedMelodyTrack(chart).map(n=>n.midi)),[65]);
 assert.equal(updateBarStart(0,1),false);
 assert.deepEqual(plain(review.reviewedMelodyTrack(chart).map(n=>n.midi)),[65]);
});
test('merging two independently corrected measures must retain both detector originals for reset',()=>{
 const {chart,mergeBar}=fixture();
 for(const [i,chord] of [[0,'F'],[1,'Dm']])review.setTranscriptionCorrection(chart,chart.bars[i],2*i+2,'chords',[{start:2*i,end:2*i+2,chord}]);
 mergeBar(); const [owner]=chart.bars;
 assert.deepEqual(plain(owner.chord_events.map(x=>x.chord)),['F','Dm']);
 review.resetTranscriptionCorrection(chart,owner,4,'chords');
 assert.deepEqual(plain(owner.chord_events.map(x=>x.chord)),['C','G']);
});
test('a suppressed pickup cannot reappear when trimming or deleting the first bar',()=>{
 const {chart,updateBarStart,deleteBar}=fixture();
 review.setTranscriptionCorrection(chart,chart.bars[0],2,'melody',[]);
 const before=JSON.stringify(chart);
 assert.equal(updateBarStart(0,1),false);deleteBar();
 assert.equal(JSON.stringify(chart),before);
});
test('an empty lead-in may be trimmed while retaining a later reviewed note',()=>{
 const {chart,updateBarStart}=fixture();
 chart.melody.events=[{start:1.2,end:1.5,midi:60}];
 review.setTranscriptionCorrection(chart,chart.bars[0],2,'melody',[{start:1.2,end:1.5,midi:65}]);
 assert.equal(updateBarStart(0,1),true);
 assert.deepEqual(plain(review.reviewedMelodyTrack(chart).map(n=>n.midi)),[65]);
});
test('new ownership correctly splits a detected stream in both a split and a moved barline',()=>{
 for(const split of [true,false]){
  const {chart,updateBarStart,splitBar}=fixture(),first=chart.bars[0];
  first.chord_events=[{start:0,end:1,chord:'C',confidence:.91},{start:1,end:2,chord:'Em',confidence:.82}];
  review.setTranscriptionCorrection(chart,first,2,'chords',[{start:0,end:2,chord:'F'}]);
  if(split)splitBar();else assert.equal(updateBarStart(1,1),true);
  for(let i=0;i<2;i++)review.resetTranscriptionCorrection(chart,chart.bars[i],chart.bars[i+1]?.start??4,'chords');
  assert.deepEqual(plain(chart.bars.slice(0,2).flatMap(b=>b.chord_events.map(e=>[e.start,e.end,e.chord,e.confidence??null]))),split?
    [[0,1,'C',.91],[1,2,'Em',.82]]:[[0,1,'C',.91],[1,2,'Em',.82],[2,4,'G',null]]);
 }
});
test('captures made in different chart keys reset on the current key, including nested alternatives',()=>{
 const {chart,mergeBar}=fixture(),[a,b]=chart.bars;
 a.chord_events[0].alternatives=[{chord:'Em'}];
 review.setTranscriptionCorrection(chart,a,2,'chords',[{start:0,end:2,chord:'F'}]);
 chart.key_offset=2;for(const bar of chart.bars)transpose.transposeBarChordFields(bar,2);
 review.setTranscriptionCorrection(chart,b,4,'chords',[{start:2,end:4,chord:'Dm'}]);
 mergeBar();review.resetTranscriptionCorrection(chart,a,4,'chords');
 assert.deepEqual(plain(a.chord_events.map(e=>e.chord)),['D','A']);
 assert.equal(a.chord_events[0].alternatives[0].chord,'F#m');
});
test('an already-stale retained detector backup blocks restructuring without any partial mutation',()=>{
 const {chart,mergeBar}=fixture();
 review.setTranscriptionCorrection(chart,chart.bars[1],4,'chords',[{start:2,end:4,chord:'Am'}]);
 chart.bars[1].transcription_review.chords.capture_bounds=[3,4];
 const before=JSON.stringify(chart);mergeBar();assert.equal(JSON.stringify(chart),before);
});
