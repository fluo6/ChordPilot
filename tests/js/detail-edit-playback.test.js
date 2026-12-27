const test = require('node:test');
const assert = require('node:assert/strict');
const {loadScript} = require('./helpers/load-script');
const events = loadScript('src/renderer/chord-events.js',['barChordEvents','activeChordEvent']);
function fixture(field) {
 const chart={duration:4,beat_times:[0,.5,1,1.5,2,2.5,3,3.5],bars:[
  {start:0,chord:'C',lyrics:'first',chord_events:[{start:0,end:1,chord:'C'},{start:1,end:2,chord:'F'}]},
  {start:2,chord:'G',lyrics:'second',chord_events:[{start:2,end:4,chord:'G'}]}]};
 const state={chart,selectedIndex:0,selectedChordEventIndex:0,activeIndex:0,activeChordEventIndex:0};
 const input={tagName:'INPUT',value:'draft'};
 const elements={audioPlayer:{currentTime:1.2,duration:4,paused:false},[field]:input};
 const document={activeElement:input};
 const api=loadScript('src/renderer/bars.js',['updateActiveBarFromPlayback','updateSelectedBarFromDetail'],{
  state,elements,document,hasChart:()=>true,...events,getSelectedBar:()=>chart.bars[state.selectedIndex],updateRowState(){},renderBars(){}
 });
 return {state,chart,elements,document,api,input};
}
for(const field of ['detailChordInput','detailLyricsInput','detailNotesInput','detailStartInput','detailSectionInput','detailRepeatEndInput']) {
 test(`playback retains the edit target for ${field} across event and bar boundaries`,()=>{
  const f=fixture(field);
  f.api.updateActiveBarFromPlayback();
  assert.equal(f.state.activeChordEventIndex,1);
  assert.equal(f.state.selectedChordEventIndex,0);
  f.elements.audioPlayer.currentTime=2.2;
  f.api.updateActiveBarFromPlayback();
  assert.equal(f.state.activeIndex,1);
  assert.equal(f.state.selectedIndex,0);
  if(field==='detailLyricsInput') {
   f.api.context.renderBars=()=>{};
   f.api.updateSelectedBarFromDetail('lyrics','edited first');
   assert.deepEqual(f.chart.bars.map(b=>b.lyrics),['edited first','second']);
  }
  f.document.activeElement={tagName:'BODY'};
  f.api.updateActiveBarFromPlayback();
  assert.equal(f.state.selectedIndex,1);
 });
}
test('focused transcription edit stays on the same bar while transport advances',()=>{
 const f=fixture('unrelated');
 f.input.closest=selector=>selector==='#transcriptionReview'?{}:null;
 f.elements.audioPlayer.currentTime=2.2;
 f.api.updateActiveBarFromPlayback();
 assert.equal(f.state.activeIndex,1);assert.equal(f.state.selectedIndex,0);
 f.document.activeElement={tagName:'BODY'};
 f.api.updateActiveBarFromPlayback();
 assert.equal(f.state.selectedIndex,1);
});
test('ordinary navigation follows transport even when an unrelated input has focus',()=>{
 const f=fixture('unrelated');
 f.elements.audioPlayer.currentTime=2.2;
 f.api.updateActiveBarFromPlayback();
 assert.equal(f.state.selectedIndex,1);
});
test('chart correction form owns the selected event until its focus leaves',()=>{
 const f=fixture('unrelated'),form={_detailEditOwner:{chart:f.chart,bar:f.chart.bars[0],event:0}};
 f.input.closest=selector=>selector==='.chart-chord-edit'?form:null;
 f.elements.audioPlayer.currentTime=2.2;
 f.api.updateActiveBarFromPlayback();
 assert.equal(f.state.activeIndex,1);assert.equal(f.state.selectedIndex,0);
 f.document.activeElement={tagName:'BODY'};
 f.api.updateActiveBarFromPlayback();assert.equal(f.state.selectedIndex,1);
});
test('form tied to a replaced chart cannot freeze playback selection',()=>{
 const f=fixture('unrelated'),form={_detailEditOwner:{chart:{},bar:{},event:0}};
 f.input.closest=selector=>selector==='.chart-chord-edit'?form:null;
 f.elements.audioPlayer.currentTime=2.2;
 f.api.updateActiveBarFromPlayback();assert.equal(f.state.selectedIndex,1);
});
test('song section editor retains its section when playback advances',()=>{
 const f=fixture('unrelated');f.chart.bars[0].section_id='a';f.chart.bars[1].section_id='b';
 const form={_chart:f.chart,_id:'a'};
 f.input.closest=selector=>selector==='#songStructureForm'?form:null;
 f.elements.audioPlayer.currentTime=2.2;
 f.api.updateActiveBarFromPlayback();
 assert.equal(f.state.activeIndex,1);assert.equal(f.state.selectedIndex,0);
 f.document.activeElement={tagName:'BODY'};
 f.api.updateActiveBarFromPlayback();assert.equal(f.state.selectedIndex,1);
});
test('focused event-review submit remains on its editing bar',()=>{
 const f=fixture('unrelated');f.input.tagName='BUTTON';
 f.input.closest=selector=>['#transcriptionReview','#transcriptionReview form'].includes(selector)?{}:null;
 f.elements.audioPlayer.currentTime=2.2;
 f.api.updateActiveBarFromPlayback();assert.equal(f.state.selectedIndex,0);
 f.document.activeElement={tagName:'BODY'};f.api.updateActiveBarFromPlayback();assert.equal(f.state.selectedIndex,1);
});
