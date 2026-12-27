const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript,plain}=require('./helpers/load-script');
const events=loadScript('src/renderer/chord-events.js',['barChordEvents','summarizeChordEvents']);
const review=loadScript('src/renderer/transcription-review.js',['transcriptionBasis','transcriptionRawEvents','effectiveTranscriptionEvents','setTranscriptionCorrection','transcriptionReviewStatus']);
function fixture(){
  const chart={duration:6,bars:[
    {start:0,chord:'C',chord_events:[{start:0,end:1,chord:'C'},{start:1,end:2,chord:'G7'}],bass_events:[{start:.8,end:1.8,midi:40,attack_start:.8}]},
    {start:2,chord:'F',chord_events:[{start:2,end:3,chord:'F'},{start:3,end:4,chord:'Dm'}],bass_events:[{start:2.2,end:3.1,midi:43,attack_start:2.2}]},
    {start:4,chord:'Am',chord_events:[{start:4,end:6,chord:'Am'}],bass_events:[{start:4.1,end:5.8,midi:45,attack_start:4.1}]}
  ]},state={chart,selectedIndex:1,activeIndex:1};
  function summary(bar){const e=events.summarizeChordEvents(bar.chord_events);if(e)bar.chord=e.chord;}
  const helpers=loadScript('src/renderer/actions.js',['captureMeasureEvidence','restoreMeasureEvidence','restoreChordMeasureEvidence'],{...review,...events,state,cloneBar:b=>JSON.parse(JSON.stringify(b)),syncBarChordSummary:summary});
  const {updateBarStart}=loadScript('src/renderer/bars.js',['updateBarStart'],{...helpers,state,...events,renumberBars(){},syncBarChordSummary:summary,setStatus(){}});
  return {chart,state,updateBarStart};
}
function bass(c){return plain(c.bars.map(b=>b.bass_events.map(n=>[n.start,n.end,n.midi,n.attack_start])));}
function chords(c){return plain(c.bars.map((b,i)=>events.barChordEvents(b,c.bars[i+1]?.start??c.duration).map(n=>[n.start,n.end,n.chord])));}
test('moving a bar boundary repartitions bass and timed sub-bar chords without retiming the recording',()=>{
 const f=fixture();
 assert.equal(f.updateBarStart(1,1.5),true);
 assert.deepEqual(bass(f.chart),[[[.8,1.5,40,.8]],[[1.5,1.8,40,.8],[2.2,3.1,43,2.2]],[[4.1,5.8,45,4.1]]]);
 assert.deepEqual(chords(f.chart),[[[0,1,'C'],[1,1.5,'G7']],[[1.5,2,'G7'],[2,3,'F'],[3,4,'Dm']],[[4,6,'Am']]]);
});
test('moving a boundary across another measure reassigns source-time evidence and retains selected identity',()=>{
 const f=fixture(),target=f.chart.bars[1];
 assert.equal(f.updateBarStart(1,5),true);
 assert.equal(f.chart.bars[f.state.selectedIndex],target);
 assert.deepEqual(bass(f.chart),[[[.8,1.8,40,.8],[2.2,3.1,43,2.2]],[[4.1,5,45,4.1]],[[5,5.8,45,4.1]]]);
 assert.deepEqual(chords(f.chart),[[[0,1,'C'],[1,2,'G7'],[2,3,'F'],[3,4,'Dm']],[[4,5,'Am']],[[5,6,'Am']]]);
});
test('moving a border preserves a valid manual review and resets verification on the new interval',()=>{
 const f=fixture(),c=f.chart;
 review.setTranscriptionCorrection(c,c.bars[0],2,'bass',[{start:.8,end:1.8,midi:41}]);
 assert.equal(f.updateBarStart(1,1.5),true);
 assert.deepEqual(plain(review.effectiveTranscriptionEvents(c,c.bars[0],1.5,'bass').map(n=>[n.start,n.end,n.midi])),[[.8,1.5,41]]);
 assert.deepEqual(plain(review.effectiveTranscriptionEvents(c,c.bars[1],4,'bass').map(n=>[n.start,n.end,n.midi])),[[1.5,1.8,41],[2.2,3.1,43]]);
 assert.equal(review.transcriptionReviewStatus(c,c.bars[1],4,'bass'),'Unverified');
});
test('stale bar review blocks moving ownership until it has been reconciled',()=>{
 const f=fixture(),c=f.chart;
 review.setTranscriptionCorrection(c,c.bars[0],2,'bass',[{start:.8,end:1.8,midi:41}]);
 c.bars[0].bass_events[0].midi=42;const before=JSON.stringify(c.bars);
 assert.equal(f.updateBarStart(1,1.5),false);assert.equal(JSON.stringify(c.bars),before);
});

test('clearing the numeric input before entering a new bar time never moves the bar to zero',()=>{
 const f=fixture();
 // A pickup often starts after source zero, making the old Number("") path valid.
 f.chart.bars[0].start=.3;
 const before=JSON.stringify(f.chart.bars);
 assert.equal(f.updateBarStart(1,""),false);assert.equal(JSON.stringify(f.chart.bars),before);
});

test('reordering a bar across repeat markers cannot create an orphan repeat; same-order timing correction remains allowed',()=>{
 const f=fixture();f.chart.bars[1].repeat_start=true;f.chart.bars[2].repeat_end=2;
 const before=JSON.stringify(f.chart);
 assert.equal(f.updateBarStart(1,5),false);
 assert.equal(JSON.stringify(f.chart),before);
 assert.equal(f.updateBarStart(1,1.5),true);
 assert.equal(f.chart.bars[1].repeat_start,true);
 assert.equal(f.chart.bars[2].repeat_end,2);
});
test('a moved bar owns a valid chord selection after the original subevents have moved away',()=>{
 const f=fixture();f.state.selectedChordEventIndex=1;
 assert.equal(f.updateBarStart(1,5),true);
 assert.equal(f.state.selectedIndex,2);
 assert.equal(f.chart.bars[2].chord_events.length,1);
 assert.equal(f.state.selectedChordEventIndex,0);
});
