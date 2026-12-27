const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript,plain}=require('./helpers/load-script');

test('a short inferred measure uses its own beat count and measured anchors',()=>{
  const {chordBeatLayout}=loadScript('src/renderer/chart-layout.js',['chordBeatLayout']);
  const model=chordBeatLayout({start:4,time_signature:'2/4'},5,{time_signature:'4/4',beat_times:[4,4.51,5,5.5]});
  assert.equal(model.beats,2);assert.deepEqual(plain(model.anchors),[4,4.51,5]);
  const {bassRhythm}=loadScript('src/renderer/bass-view.js',['bassRhythm']);
  assert.equal(bassRhythm([],{start:4,time_signature:'2/4'},5,{time_signature:'4/4',beat_times:[4,4.51,5]}).beats,2);
});

test('one density setting groups measures consistently without changing chart data',()=>{
  const state={barsPerLine:2,chart:{bars:Array.from({length:11},(_,i)=>({number:i+1,start:i*2,section:i<5?'Intro':'Verse',chord:'C'}))}};
  const original=JSON.stringify(state.chart);
  const layout=loadScript('src/renderer/chart-layout.js',['chartBarsPerLine'],{state});
  const {chartRows}=loadScript('src/renderer/bars.js',['chartRows'],{state,hasChart:()=>true,...layout});
  assert.deepEqual(plain(chartRows()).map(row=>row.length),[2,2,1,2,2,2]);
  state.barsPerLine=4;
  assert.deepEqual(plain(chartRows()).map(row=>row.length),[4,1,4,2]);
  state.barsPerLine=3;
  assert.equal(layout.chartBarsPerLine(),4);
  assert.equal(JSON.stringify(state.chart),original);
});

function node(index,top=0){
  const classes=new Set();
  const system={getBoundingClientRect:()=>({top,bottom:top+120}),scrollIntoView(options){this.scrolled=options;}};
  return {dataset:{index:String(index)},style:{setProperty(){}},classList:{toggle(name,value){value?classes.add(name):classes.delete(name)}},
    setAttribute(name,value){this[name]=value},removeAttribute(name){delete this[name]},closest:()=>system,classes,system};
}

test('playback highlights and follows systems only when needed, respecting manual suspension',()=>{
  let now=1000;
  const nodes=[node(0,40),node(1,500),node(2,500)];
  const state={chartAutoFollow:true,selectedIndex:0,chart:{bars:[{start:0},{start:2},{start:4}],duration:6}};
  const preview={querySelectorAll:()=>nodes,getBoundingClientRect:()=>({top:0,bottom:300}),addEventListener(){}};
  const controls={chartPreview:preview,audioPlayer:{paused:false},chartResumeFollowBtn:{hidden:true},chartAutoFollowInput:{checked:true}};
  const helpers=loadScript('src/renderer/chart-layout.js',['registerChartPlayback','updateChartPlayback','suspendChartFollow','resumeChartFollow'],
    {state,elements:controls,performance:{now:()=>now},window:{innerHeight:800},document:{activeElement:null}});
  helpers.registerChartPlayback();
  helpers.updateChartPlayback(0,0);
  assert.equal(nodes[0].classes.has('active'),true);
  assert.equal(nodes[0].classes.has('selected'),true);
  assert.equal(nodes[0].system.scrolled,undefined);
  helpers.suspendChartFollow();
  state.selectedIndex=1;
  helpers.updateChartPlayback(2,1);
  assert.equal(nodes[0].classes.has('active'),false);
  assert.equal(nodes[1].classes.has('active'),true);
  assert.equal(nodes[0].classes.has('selected'),false);
  assert.equal(nodes[1].classes.has('selected'),true);
  assert.equal(nodes[1].system.scrolled,undefined);
  assert.equal(controls.chartResumeFollowBtn.hidden,false);
  helpers.resumeChartFollow();
  assert.ok(nodes[1].system.scrolled);
  delete nodes[1].system.scrolled;
  helpers.suspendChartFollow();now+=9000;
  helpers.updateChartPlayback(2.2,1);
  assert.ok(nodes[1].system.scrolled,'follow resumes after timeout even within the same system');
  state.chartAutoFollow=false;
  helpers.updateChartPlayback(4,2);
  assert.equal(nodes[2].classes.has('active'),true);
  assert.equal(nodes[2].system.scrolled,undefined);
  controls.audioPlayer.paused=true;
  state.chartAutoFollow=true;now+=9000;
  helpers.updateChartPlayback(0,0);
  assert.equal(nodes[0].classes.has('active'),true);
  assert.equal(nodes[0].system.scrolled,undefined);
});

test('anchored compound pulses share the same nonuniform written timing across chord and score views',()=>{
 const {chordBeatLayout}=loadScript('src/renderer/chart-layout.js',['chordBeatLayout']);
 const {bassRhythm}=loadScript('src/renderer/bass-view.js',['bassRhythm']);
 const {drumRhythm}=loadScript('src/renderer/drum-view.js',['drumRhythm'],{bassRhythm});
 const {melodyRhythm}=loadScript('src/renderer/melody-view.js',['melodyRhythm']);
 const bar={start:0,time_signature:'6/8'},chart={time_signature:'6/8',beat_times:[0,1,3]};
 const events=[{start:0,end:1,chord:'C'},{start:1,end:3,chord:'G'}];
 const models=[chordBeatLayout(bar,3,chart,events),bassRhythm([],bar,3,chart),drumRhythm([],bar,3,chart),melodyRhythm([],bar,3,chart)];
 for(const model of models){assert.equal(model.anchors.length,7);assert.equal(model.anchors[3],1);}
 assert.equal(models[0].events[1].offset,3);
 const pickup=chordBeatLayout({...bar,time_signature:'9/8',pickup_beats:6},3,chart,events);
 assert.equal(pickup.anchors[3],1);assert.equal(pickup.labels[0],4);
 // Missing end anchor is not proof of a dotted-quarter grid.
 assert.equal(chordBeatLayout(bar,3,{...chart,beat_times:[0,1]},events).anchors[3],1.5);
});

test('switching chart renderer does not leave scrollbar-follow handling bound to the old view',()=>{
 const handlers={},host={_chartFollowEvents:false,addEventListener:(event,handler)=>{handlers[event]=handler;}};
 const makeView=()=>({querySelectorAll:()=>[],getBoundingClientRect:()=>({top:0,bottom:300}),closest:()=>host});
 const table=makeView(),preview=makeView(),resume={hidden:true};
 const state={chartRenderer:'table',chartAutoFollow:true,selectedIndex:-1,activeIndex:-1,chart:{bars:[]}};
 const elements={chartPreview:preview,barsTable:table,chartResumeFollowBtn:resume,audioPlayer:{paused:true}};
 const api=loadScript('src/renderer/chart-layout.js',['registerChartPlayback'],{state,elements,performance:{now:()=>1000},window:{innerHeight:800,addEventListener(){}},document:{}});
 api.registerChartPlayback();state.chartRenderer='ireal';api.registerChartPlayback();
 handlers.pointerdown({target:preview});
 assert.equal(resume.hidden,false);
});
test('table selection scrolls to the chosen row even while playback cursor is still on another row',()=>{
 const seen=[],rows=[0,1,2].map(i=>({classList:{toggle(){}},scrollIntoView(){seen.push(i)}}));
 const state={chartRenderer:'table',selectedIndex:2,activeIndex:0,barRows:rows};
 const api=loadScript('src/renderer/shell.js',['updateRowState'],{state,elements:{activeBarText:{}}});
 for(const name of ['renderChartPreview','updateDetailPane','updateTimelineSelection','updateTimelineTransportInfo','updateButtons'])api.context[name]=()=>{};
 api.context.getBarLabel=()=>'';api.updateRowState({scroll:true});assert.deepEqual(seen,[2]);
});

test('spreadsheet pickup leading placeholders cannot seek to nonexistent beats',()=>{
 const state={chart:{duration:1,time_signature:'4/4',bars:[{start:0,pickup_beats:1,chord:'C'}]},spreadsheetChart:{barsPerLine:1,beatsPerCell:1}};
 const {chordBeatLayout}=loadScript('src/renderer/chart-layout.js',['chordBeatLayout']);
 const {spreadsheetChartModel}=loadScript('src/renderer/spreadsheet-chart.js',['spreadsheetChartModel'],{
  state,chordBeatLayout,barEndTime:()=>1,chordEventsForBar:()=>[{start:0,end:1,chord:'C'}],formatChordDisplay:s=>s,
  chartRows:()=>[[{index:0,section:'Intro',bar:state.chart.bars[0]}]]});
 const cells=spreadsheetChartModel().rows[0].cells.slice(1);
 assert.deepEqual(plain(cells.map(c=>c.text)),['','','','C']);
 assert.deepEqual(plain(cells.map(c=>c.index??null)),[null,null,null,0]);
 assert.equal(cells[3].beat,4);
});

test('malformed imported local meter cannot override a valid project meter or turn a string pickup into a short measure',()=>{
 const {chordBeatLayout}=loadScript('src/renderer/chart-layout.js',['chordBeatLayout']);
 const {bassRhythm}=loadScript('src/renderer/bass-view.js',['bassRhythm']);
 const {drumRhythm}=loadScript('src/renderer/drum-view.js',['drumRhythm'],{bassRhythm});
 const {melodyRhythm}=loadScript('src/renderer/melody-view.js',['melodyRhythm']);
 for(const override of ['bad','7/x','0/8','  ']) {
   for(const [pickup,expected] of [[2,2],['2',6],[true,6],[1.5,6]]){
     const bar={start:0,time_signature:override,pickup_beats:pickup},chart={time_signature:'6/8'};
     const models=[chordBeatLayout(bar,2,chart),bassRhythm([],bar,2,chart),drumRhythm([],bar,2,chart),melodyRhythm([],bar,2,chart)];
     for(const model of models) { assert.equal(model.beats,expected); assert.equal(model.anchors.length,expected+1); }
     for(const model of models.slice(1)) {assert.equal(model.beatValue,8);assert.equal(model.fullBeats,6);}
   }
 }
});

test('grouped spreadsheet pickup cells start on a sounded written beat and use the shared meter',()=>{
 const {chordBeatLayout}=loadScript('src/renderer/chart-layout.js',['chordBeatLayout']);
 function labels(meter,override,pickup,width){
  const bar={start:0,number:0,pickup_beats:pickup,time_signature:override,chord:'C'};
  const state={chart:{duration:1,time_signature:meter,bars:[bar]},spreadsheetChart:{barsPerLine:1,beatsPerCell:width}};
  const {spreadsheetChartModel}=loadScript('src/renderer/spreadsheet-chart.js',['spreadsheetChartModel'],{
   state,chordBeatLayout,barEndTime:()=>1,chordEventsForBar:()=>[{start:0,end:1,chord:'C'}],formatChordDisplay:s=>s,
   chartRows:()=>[[{index:0,section:'Pickup',bar}]]});
  return plain(spreadsheetChartModel().rows[0].cells.slice(1).map(c=>c.index===undefined?null:c.beat));
 }
 assert.deepEqual(labels('4/4','',1,2),[null,4]);
 assert.deepEqual(labels('4/4','',3,2),[2,3]);
 assert.deepEqual(labels('6/8','bad',2,4),[null,5]);
 assert.deepEqual(labels('3/4','garbled',1,6),[3]);
 assert.deepEqual(labels('4/4','',undefined,2),[1,3]);
});
