const test=require('node:test'),assert=require('node:assert/strict'),{loadScript}=require('./helpers/load-script');
function fixture(sourceTime,media,rate,duration){
 const state={unlinkedSourceTime:sourceTime,audioPreview:rate?{tempoRate:rate}:null,timelineZoom:1},player={currentTime:media,duration:duration/(rate||1),src:sourceTime==null?'local.wav':''};
 const viewport={querySelector:()=>({offsetLeft:0,offsetWidth:1000}),clientWidth:100,scrollLeft:0},elements={audioPlayer:player,timelineViewport:viewport};
 let syncs=0,updates=0;
 const hooks={state,elements,getChartDuration:()=>duration,renderTimeline(){},syncStemTimes(){syncs++},updateActiveBarFromPlayback(){},updatePlayhead(){updates++}};
 const shell=loadScript('src/renderer/shell.js',['setTimelineZoom','timelineSourceCursor'],hooks);
 const keyboard=loadScript('src/renderer/keyboard.js',['seekRelative'],{...hooks,...shell});
 return {state,player,viewport,...shell,...keyboard,syncs:()=>syncs,updates:()=>updates};
}
test('zoom centers on the source cursor in offline, linked 1.5× preview and original modes',()=>{
 for(const f of [fixture(45,0,null,100),fixture(null,30,1.5,100),fixture(null,45,1,100)]){
   f.setTimelineZoom(2);assert.equal(f.viewport.scrollLeft,400);
 }
});
test('offline arrow seeks and clamps original seconds without touching the media or stems',()=>{
 const f=fixture(12,0,null,20);
 f.seekRelative(5);assert.equal(f.state.unlinkedSourceTime,17);
 f.seekRelative(5);assert.equal(f.state.unlinkedSourceTime,20);
 f.seekRelative(-50);assert.equal(f.state.unlinkedSourceTime,0);
 assert.equal(f.player.currentTime,0);assert.equal(f.syncs(),0);assert.equal(f.updates(),3);
});
test('five second arrows respect actual preview rate without changing original 1× transport',()=>{
 for(const rate of [1,1.5,.75]){
  const f=fixture(null,6/rate,rate,20);
  f.seekRelative(5);assert.ok(Math.abs(f.player.currentTime*rate-11)<1e-8);
  f.seekRelative(-20);assert.equal(f.player.currentTime,0);
  f.seekRelative(30);assert.equal(f.player.currentTime*rate,20);
  assert.equal(f.syncs(),3);assert.equal(f.state.unlinkedSourceTime,null);
 }
});
