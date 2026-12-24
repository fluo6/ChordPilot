const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
const {savedAudioFingerprint,isOriginalSourceUnverified}=loadScript('src/renderer/actions.js',['savedAudioFingerprint','isOriginalSourceUnverified']);
const {preserveTrackReviews}=loadScript('src/renderer/transcription-review.js',['preserveTrackReviews']);

function setup(analyzeDrums){
  const state={audio:{path:'song'},chart:{bars:[{chord:'C/E',lyrics:'edited'}],stems:{ok:true,stems:[{name:'drums',path:'stem'}]},drums:{ok:true,events:[]}}};
  const noop=()=>{};
  const ctx={state,savedAudioFingerprint,isOriginalSourceUnverified,StemManifest:require("../../src/renderer/stem-manifest"),elements:{},window:{chordPilot:{analyzeDrums}},hasChart:()=>true,setStatus:noop,appendLog:noop,addJob:noop,finishJob:noop,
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
  app.state.chart.stems.stems=[{name:"drums",id:"missing",exists:false},{name:"drums",id:"d",url:"d.wav",content_sha256:"a".repeat(64)},{name:"drums",id:"duplicate",url:"duplicate.wav"}];
  assert.equal(app.hasDrumStem(),true);
  await app.analyzeDrums();
  assert.deepEqual(JSON.parse(JSON.stringify(call.expectedStemIds)),{drums:"d"});
  assert.deepEqual(JSON.parse(JSON.stringify(call.requestedTakeHashes)),{drums:"a".repeat(64)});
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
test('drum result cannot verify or replace a score after the displayed take changes in the same chart',async()=>{
 let finish;const app=setup(()=>new Promise(resolve=>finish=resolve));
 const old=app.state.chart.drums, job=app.analyzeDrums();
 app.state.chart.stems.stems[0]={name:'drums',path:'replacement'};
 finish({ok:true,events:[{time:1,instrument:'kick'}]});await job;
 assert.equal(app.state.chart.drums,old);
});

test("full/chord reanalysis preserves drum reviews with exact bounds and archives changed intervals",()=>{
 const StemManifest=require("../../src/renderer/stem-manifest");
 const {preserveDrumAnalysis}=loadScript('src/renderer/actions.js',['preserveDrumAnalysis'],{StemManifest,preserveTrackReviews});
 const entry={events:[{time:.25,instrument:'snare',manual:true}],basis:'saved'};
 const previous={duration:4,stems:{ok:true,stems:[{name:'drums',id:'legacy',path:'old.wav'}]},drums:{ok:true,events:[]},bars:[{start:0,transcription_review:{drums:entry}},{start:2}]};
 const next={duration:4,stems:previous.stems,bars:[{start:0},{start:2}]};
 preserveDrumAnalysis(next,previous);
 assert.equal(next.drums.stale,false);
 assert.deepEqual(JSON.parse(JSON.stringify(next.bars[0].transcription_review?.drums)),entry);
 const changed={duration:4,stems:{ok:true,stems:[{name:'drums',id:'legacy',path:'new.wav'}]},bars:[{start:0},{start:1.9}]};
 preserveDrumAnalysis(changed,previous);
 assert.equal(changed.drums.stale,true);
 assert.deepEqual(JSON.parse(JSON.stringify(changed.drums.previous_reviews)),[{start:0,end:2,review:entry}]);
 assert.equal(changed.bars[0].transcription_review,undefined);
});

test("late drum result cannot apply after source is invalidated without a project switch",async()=>{
 let finish; const app=setup(()=>new Promise(resolve=>finish=resolve)),old=app.state.chart.drums;
 const job=app.analyzeDrums();app.state.audio.exists=false;finish({ok:true,events:[{time:0,instrument:"snare"}]});await job;
 assert.equal(app.state.chart.drums,old);
});

test("regeneration retains an exact component review across relocation but makes replaced bytes stale",async()=>{
 const hash="a".repeat(64), other="b".repeat(64);
 const StemManifest=require("../../src/renderer/stem-manifest");
 const {preserveDrumAnalysis}=loadScript('src/renderer/actions.js',['preserveDrumAnalysis'],{StemManifest,preserveTrackReviews});
 const old={stems:{ok:true,stems:[{name:"drums",path:"old.wav",content_sha256:hash}]},drums:{ok:true,events:[],fingerprint:"reviewed"},bars:[]};
 for(const [path,digest,stale] of [["new.wav",hash,false],["old.wav",other,true],["old.wav",undefined,true]]){
   const next={stems:{ok:true,stems:[{name:"drums",path,content_sha256:digest}]},bars:[]};
   preserveDrumAnalysis(next,old);assert.equal(next.drums.stale,stale);
 }
 const app=setup(async()=>({ok:true,events:[]}));app.state.chart.stems=old.stems;
 app.state.chart.melody={ok:true,events:[]};app.state.chart.stems.stems.push({name:"vocals",path:"old-vocal.wav",content_sha256:hash});
 const updated={ok:true,stems:[{name:"drums",path:"new.wav",content_sha256:hash},{name:"vocals",path:"old-vocal.wav",content_sha256:other}]};
 app.context.window.chordPilot.prepareStems=async()=>updated;
 await app.context.runDrumJob(true);
 assert.equal(app.state.chart.drums.stale,false);
 assert.equal(app.state.chart.melody.stale,true);
});
