const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
test('seek explicitly updates missing-source resume clock; selection alone does not',()=>{
 const state={chart:{bars:[{start:0},{start:2}]},selectedIndex:0,unlinkedSourceTime:1.25},audioPlayer={currentTime:0},calls=[];
 const globals={state,elements:{audioPlayer},hasChart:()=>true,barChordEvents:bar=>[{start:bar.start,end:bar.start+2}],updateRowState(){},syncStemTimes(){},updatePlayhead(){calls.push('playhead')}};
 const api=loadScript('src/renderer/bars.js',['selectBar'],globals);
 Object.assign(api.context,{chordEventsForBar:index=>[{start:state.chart.bars[index].start}],updateActiveBarFromPlayback:()=>calls.push('active')});
 api.selectBar(1,false);assert.equal(state.selectedIndex,1);assert.equal(state.unlinkedSourceTime,1.25);
 api.selectBar(1,true);assert.equal(state.unlinkedSourceTime,2);assert.equal(audioPlayer.currentTime,0);
 assert.deepEqual(calls,['active','playhead']);
});
for(const [label,rate,unlinked,media,expected] of [['normal',1,null,1.5,3],['preview',1.5,null,5,15],['offline',1,7.5,0,15]])test(`beat highlight uses ${label} source clock`,()=>{
 const active=[];const markers=Array.from({length:40},(_,i)=>({dataset:{index:String(i)},classList:{toggle(cls,b){if(cls==='active'&&b)active.push(i)}}}));
 const {updateBeatHighlight}=loadScript('src/renderer/timeline.js',['updateBeatHighlight'],{state:{audioPreview:{tempoRate:rate},unlinkedSourceTime:unlinked},elements:{audioPlayer:{currentTime:media}},beatTimes:()=>Array.from({length:40},(_,i)=>i/2),document:{querySelectorAll:()=>markers}});
 updateBeatHighlight();assert.deepEqual(active,[expected]);
});
