const test=require('node:test'),assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
const {savedAudioFingerprint,isOriginalSourceUnverified}=loadScript('src/renderer/actions.js',['savedAudioFingerprint','isOriginalSourceUnverified']);
function fixture(kind,method,behavior){
 const state={audio:{path:'song'},chart:{bars:[{start:0,chord:'C'}],stems:{ok:true,stems:[]}},jobs:[]},statuses=[],dialogs=[];
 const no=()=>{},addJob=(message,status)=>{const job={message,status};state.jobs.unshift(job);return job},finishJob=(job,message,status='done')=>Object.assign(job,{message,status});
 const api=loadScript('src/renderer/'+kind+'-actions.js',[method],{state,savedAudioFingerprint,isOriginalSourceUnverified,StemManifest:require('../../src/renderer/stem-manifest'),window:{chordPilot:{analyzeDrums:behavior,analyzeMelody:behavior,prepareStems:behavior}},
  hasChart:()=>true,setAnalysisActive:a=>state.isAnalyzing=a,updateButtons:no,renderBars:no,renderStems:no,renderHome:no,
  addJob,finishJob,setStatus:s=>statuses.push(s),showErrorDialog:(...x)=>dialogs.push(x),appendLog:no});
 return {state,statuses,dialogs,run:api[method]};
}
const cases=[['drum','analyzeDrums',{ok:true,events:[]}],['melody','analyzeMelody',{ok:true,events:[]}],['drum','prepareDrumStems',{ok:true,stems:[]}],['melody','prepareMelodyStems',{ok:true,stems:[]}]];
for(const [kind,method,result] of cases){
 test(method+' completes same started row and does not leave phantom processing',async()=>{
  const f=fixture(kind,method,async()=>result);await f.run();
  assert.equal(f.state.jobs.length,1);assert.equal(f.state.jobs[0].status,'done');assert.equal(f.state.isAnalyzing,false);
 });
 test(method+' failure terminalizes original row',async()=>{
  const f=fixture(kind,method,async()=>{throw Error('test failure')});await f.run();
  assert.equal(f.state.jobs.length,1);assert.equal(f.state.jobs[0].status,'error');assert.equal(f.dialogs.length,1);
 });
 test(method+' completion after project switch finishes old row but never updates new chart',async()=>{
  let resolve;const f=fixture(kind,method,()=>new Promise(r=>resolve=r));
  const pending=f.run();const other={bars:[{start:0,chord:'G'}]};f.state.chart=other;f.state.audio={path:'next'};f.statuses.push('Session loaded');
  resolve(result);await pending;
  assert.equal(f.state.chart,other);assert.equal(f.state.jobs.length,1);assert.equal(f.state.jobs[0].status,'done');assert.match(f.state.jobs[0].message,/previous session/);assert.equal(f.statuses.at(-1),'Session loaded');
 });
}
