const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');

function setup(analyzeDrums){
  const state={audio:{path:'song'},chart:{bars:[{chord:'C/E',lyrics:'edited'}],stems:{ok:true,stems:[{name:'drums',path:'stem'}]},drums:{ok:true,events:[]}}};
  const noop=()=>{};
  const ctx={state,StemManifest:require("../../src/renderer/stem-manifest"),elements:{},window:{chordPilot:{analyzeDrums}},hasChart:()=>true,setStatus:noop,appendLog:noop,addJob:noop,finishJob:noop,
    setAnalysisActive:active=>{state.isAnalyzing=active;},updateButtons:noop,renderBars:noop,renderStems:noop,renderHome:noop,showErrorDialog:noop};
  return {state,...loadScript('src/renderer/drum-actions.js',['analyzeDrums','hasDrumStem'],ctx)};
}
test('drum result preserves edited chart and failed rerun preserves previous hits',async()=>{
  const result={ok:true,events:[{time:.1,instrument:'kick'}]};
  const app=setup(async()=>result); const chart=app.state.chart;
  await app.analyzeDrums();
  assert.equal(app.state.chart,chart);assert.equal(chart.bars[0].chord,'C/E');assert.equal(chart.bars[0].lyrics,'edited');
  assert.equal(chart.drums,result);
  const failed=setup(async()=>{throw Error('model failed');});const old=failed.state.chart.drums;
  await failed.analyzeDrums();assert.equal(failed.state.chart.drums,old);assert.equal(failed.state.drumBusy,false);
});
test('late drum result cannot apply to a different session and duplicate job is blocked',async()=>{
  let finish,calls=0;const app=setup(()=>{calls++;return new Promise(resolve=>{finish=resolve;});});
  const job=app.analyzeDrums();await app.analyzeDrums();assert.equal(calls,1);
  app.state.chart={bars:[{chord:'Dm'}]};finish({ok:true,events:[{time:0,instrument:'snare'}]});await job;
  assert.equal(app.state.chart.drums,undefined);
});

test("web drum transcription pins the same playable take as the mixer",async()=>{
  let call;const app=setup(async p=>{call=p;return {ok:true,events:[]};});
  app.context.window.chordPilot.isWebRuntime=true;
  app.context.StemManifest=require("../../src/renderer/stem-manifest");
  app.state.chart.stems.stems=[{name:"drums",id:"missing",exists:false},{name:"drums",id:"d",url:"d.wav"},{name:"drums",id:"duplicate",url:"duplicate.wav"}];
  assert.equal(app.hasDrumStem(),true);
  await app.analyzeDrums();
  assert.deepEqual(JSON.parse(JSON.stringify(call.expectedStemIds)),{drums:"d"});
  app.state.chart.stems.stems=[{name:"drums",id:"missing",path:"missing",exists:false}];
  assert.equal(app.hasDrumStem(),false);
});

test("desktop drum transcription pins the displayed playable path",async()=>{
 let request; const app=setup(async payload=>{request=payload;return {ok:true,events:[]};});
 app.context.StemManifest=require("../../src/renderer/stem-manifest");
 app.state.chart.stems.stems=[{name:"drums",path:"missing",exists:false},{name:"drums",path:"current",url:"current"},{name:"drums",path:"later",url:"later"}];
 await app.analyzeDrums();
 assert.deepEqual(JSON.parse(JSON.stringify(request.expectedStemPaths??null)),{drums:"current"});
});
