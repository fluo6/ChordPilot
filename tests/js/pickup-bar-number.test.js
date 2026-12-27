const {test}=require('node:test'),assert=require('node:assert/strict');
const {loadScript,plain}=require('./helpers/load-script');
const BassTuning=require('../../src/renderer/bass-tuning');
const grid=loadScript('src/renderer/bass-view.js',['bassChartNotes','bassRhythm'],{BassTuning});
function scoreLabels(numbers){
  const chart={duration:4.5,tempo:120,time_signature:'4/4',bars:numbers.map((number,index)=>({
    number,start:index?(.5+(index-1)*2):0,pickup_beats:index?undefined:1,bass_events:[],
  }))};
  const saved=JSON.stringify(chart),globals={state:{chart,bassStrings:4},BassTuning,
    barEndTime:i=>chart.bars[i+1]?.start??chart.duration,bassChartNotes:grid.bassChartNotes,
    bassRhythm:grid.bassRhythm,chordEventsForBar:()=>[],chartKeyText:()=>''};
  const scope=loadScript('src/renderer/alphatab-score.js',['AlphaTabScore'],globals);
  const f=scope.AlphaTabScore.buildFixture('bass');
  assert.equal(JSON.stringify(chart),saved);
  return plain(f.measures.map(({number})=>number));
}
test('score labels preserve explicit numeric pickup 0 before bar 1 without changing stored bar IDs',()=>{
  assert.deepEqual(scoreLabels([0,1,2]),[0,1,2]);
  assert.deepEqual(scoreLabels([null,undefined,'']),[1,2,3]);
  assert.deepEqual(scoreLabels(['0',17,'18a']),['0',17,'18a']);
});
test('moving a boundary within the same position preserves original labels; a true reorder still renumbers',()=>{
  const chart={duration:8,bars:[{number:0,start:0},{number:'17a',start:2},{number:24,start:4}]};
  const state={chart,selectedIndex:1,activeIndex:0};
  const {renumberBars}=loadScript('src/renderer/shell.js',['renumberBars'],{state,hasChart:()=>true});
  const {updateBarStart}=loadScript('src/renderer/bars.js',['updateBarStart'],{state,renumberBars});
  const custom=chart.bars[1];
  assert.equal(updateBarStart(1,2.1),true);
  assert.deepEqual(chart.bars.map(x=>x.number),[0,'17a',24]);
  assert.equal(chart.bars[1],custom);
  assert.equal(updateBarStart(1,6),true);
  assert.deepEqual(chart.bars.map(x=>x.number),[1,2,3]);
  assert.equal(chart.bars[2],custom);
  assert.equal(state.selectedIndex,2);
});
