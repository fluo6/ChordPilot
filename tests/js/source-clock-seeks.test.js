const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
const element=()=>({children:[],handlers:{},dataset:{},style:{setProperty(){}},classList:{toggle(){}},
  append(...nodes){this.children.push(...nodes)},appendChild(node){this.append(node)},
  addEventListener(type,fn){this.handlers[type]=fn}});
function find(root,cls){if(root.className?.split(' ').includes(cls))return root;
  for(const child of root.children){const result=find(child,cls);if(result)return result}}
for(const rate of [1,.75,1.5]){
 for(const control of ['beat','timeline lyric','chart lyric'])test(`${control} seeks exact source clock at ${rate}x preview`,()=>{
  const audioPlayer={currentTime:0},root=element(),calls=[];
  const line={start:3.25,end:4.5,text:'fixture'};
  const state={audioPreview:rate===1?null:{tempoRate:rate},chart:{bars:[{start:0},{start:2}],lyrics:{ok:true,lines:[line]}},stemPlayers:[]};
  const globals={state,elements:{audioPlayer,beatLane:root,lyricsReferencePanel:root},
    document:{createElement:element},hasChart:()=>true,formatSeconds:String,percentAt:x=>x,timelineBodyWidth:()=>500,
    beatTimes:()=>[3.25],lyricEntries:()=>[line],barChordText:()=> 'C',drawWaveform(){},
    findActiveBarIndex:()=>1,selectBar(index,seek){state.selectedIndex=index;if(seek)audioPlayer.currentTime=2/rate;},
    syncStemTimes({isSeek}){calls.push(isSeek)},updateActiveBarFromPlayback(){},updatePlayhead(){},updateRowState(){}};
  if(control==='chart lyric'){
   const api=loadScript('src/renderer/bars.js',['renderLyricsReferencePanel'],globals);
   Object.assign(api.context,{selectBar:globals.selectBar,findActiveBarIndex:globals.findActiveBarIndex,updateActiveBarFromPlayback:globals.updateActiveBarFromPlayback});
   api.renderLyricsReferencePanel();
   find(root,'lyrics-reference-line').handlers.click();
  } else {
   const api=loadScript('src/renderer/timeline.js',['buildBeatLane','buildLane'],globals);
   Object.assign(api.context,{updatePlayhead:globals.updatePlayhead});
   if(control==='beat'){api.buildBeatLane();find(root,'beat-marker').handlers.click();}
   else {api.buildLane(root,{type:'lyrics',name:'Lyrics'});find(root,'lyric-region').handlers.click();}
  }
  assert.ok(Math.abs(audioPlayer.currentTime*rate-3.25)<1e-10);
  assert.deepEqual(calls,[true]);
 });
}
