const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
function fixture(fresh){
 const state={audio:{path:'old',name:'old'},chart:fresh?null:{title:'old'},jobs:[]};
 const notices=[],errors=[];let finish;
 const api=loadScript('src/renderer/actions.js',['analyzeAudio','runAnalysisWithOptions'],{
  state,elements:{analysisModeInput:{value:'fast'}},window:{chordPilot:{analyze:()=>new Promise((resolve,reject)=>finish={resolve,reject})}},
  setStatus:s=>notices.push(s),showErrorDialog:(...args)=>errors.push(args),clearLog(){},appendLog(){},openEditorPanel(){},
  addJob:(message,status)=>{const job={message,status};state.jobs.push(job);return job},
  finishJob:(job,message,status='done')=>Object.assign(job,{message,status}),setAnalysisActive:a=>{state.isAnalyzing=a},
  collectAnalysisOptions:()=>({})
 });
 const switchSession=()=>{state.audio={path:'new',name:'new'};state.chart={title:'new'};notices.push('Session loaded');};
 return {state,api,notices,errors,switchSession,finish:()=>finish};
}
test('fresh analysis success for replaced project completes the old job without changing new chart',async()=>{
 const f=fixture(true),pending=f.api.analyzeAudio();f.switchSession();const incoming=f.state.chart;
 f.finish().resolve({title:'old results',bars:[]});await pending;
 assert.equal(f.state.chart,incoming);assert.equal(f.state.jobs[0].status,'done');assert.equal(f.notices.at(-1),'Session loaded');
});
for(const fresh of [true,false])test('old '+(fresh?'first analysis':'refresh')+' error stays in job history, not on newly opened project',async()=>{
 const f=fixture(fresh),pending=fresh?f.api.analyzeAudio():f.api.runAnalysisWithOptions({},'Working','Refresh');
 f.switchSession();f.finish().reject(Error('old failure'));await pending;
 assert.equal(f.state.jobs[0].status,'error');assert.equal(f.notices.at(-1),'Session loaded');assert.deepEqual(f.errors,[]);assert.equal(f.state.isAnalyzing,false);
});
test('detached progress and uncorrelated terminal logs do not claim or release this tab’s job',()=>{
 const old={path:'old'},state={isAnalyzing:true,audio:old,chart:null};
 const notices=[];
 const {updateAnalysisProgressMessage,context}=loadScript('src/renderer/shell.js',['updateAnalysisProgressMessage'],{state,
  elements:{statusText:{set textContent(v){notices.push(v)}},logActiveText:{},topbarAnalysisText:{}},
  document:{}
 });
 state.analysisScope={audio:old,chart:null};state.audio={path:'new'};state.chart={title:'new'};
 updateAnalysisProgressMessage('chords: Ranking chord candidates across 33 intervals');
 assert.deepEqual(notices,[]);
 updateAnalysisProgressMessage('analysis: complete');assert.equal(state.isAnalyzing,true);
 updateAnalysisProgressMessage('analysis: failed');assert.equal(state.isAnalyzing,true);
});
test('current session analysis failure still reports actionable error',async()=>{
 const f=fixture(true),pending=f.api.analyzeAudio();f.finish().reject(Error('current failure'));await pending;
 assert.equal(f.state.jobs[0].status,'error');assert.equal(f.notices.at(-1),'current failure');assert.equal(f.errors.length,1);
});

test('only the outstanding request can finish analysis; repeated same-tab starts do not queue extra work',async()=>{
 const f=fixture(false),pending=f.api.runAnalysisWithOptions({},'Working','First');
 const duplicate=f.api.runAnalysisWithOptions({},'Working','Second');
 const repeated=f.api.analyzeAudio();assert.equal(f.state.jobs.length,1);
 assert.equal(await duplicate,null);await repeated;
 f.finish().resolve({bars:[]});await pending;assert.equal(f.state.isAnalyzing,false);
 const retry=f.api.runAnalysisWithOptions({},'Working','Second');assert.equal(f.state.jobs.length,2);
 f.finish().reject(Error('current failure'));await retry;assert.equal(f.state.isAnalyzing,false);
});
test('a missing source cannot be re-enabled by an older analysis completing',()=>{
 const classList={toggle(){}},state={audio:{path:'old',exists:false}},elements={analyzeBtn:{classList,disabled:true}};
 const {setAnalysisActive}=loadScript('src/renderer/shell.js',['setAnalysisActive'],{state,elements});
 setAnalysisActive(false);assert.equal(elements.analyzeBtn.disabled,true);
 state.audio={path:'available'};setAnalysisActive(false);assert.equal(elements.analyzeBtn.disabled,false);
});

test("full and targeted song analysis wait for an active Passage Lab request",async()=>{
 for(const fresh of [true,false]){
  const f=fixture(fresh);f.state.study={busy:true};
  const pending=fresh?f.api.analyzeAudio():f.api.runAnalysisWithOptions({},'Working','Refresh');
  // Resolve a forbidden request so this negative test cannot hang on failure.
  const launched=f.finish();if(launched)launched.resolve({title:'bad',bars:[]});
  await pending;assert.equal(launched,undefined);
 }
});

test("full and targeted reanalysis forward the saved recording fingerprint",async()=>{
 for(const fresh of [true,false]){
  const f=fixture(fresh),hash="a".repeat(64);f.state.audio.content_sha256=hash;
  let args;
  f.api.context.window.chordPilot.analyze=async(...x)=>{args=x;throw Error("decoder");};
  if(fresh)await f.api.analyzeAudio();else await f.api.runAnalysisWithOptions({}, "Working","Refresh");
  assert.equal(args[3],hash);
 }
});

test("full and targeted analysis cannot commit after the same source becomes unverified",async()=>{
 for(const targeted of [true,false]){
  const f=fixture(false),chart=f.state.chart;
  const pending=targeted?f.api.runAnalysisWithOptions({}, "Working","Refresh"):f.api.analyzeAudio();
  f.state.audio.exists=false;
  f.finish().resolve({bars:[],title:"wrong result"});
  const result=await pending;
  assert.equal(f.state.chart,chart);assert.equal(f.state.audio.exists,false);
  if(targeted)assert.equal(result,null);
  assert.equal(f.state.isAnalyzing,false);
 }
});

function fullRefreshFixture() {
 const f=fixture(false);
 f.state.chart={title:'old',duration:4,bars:[{start:0,chord:'C',lyrics:'old'},{start:2,chord:'G'}]};
 for(const key of ['preserveMelodyAnalysis','ensureChartKeyState','ensureChartTempoState','renderStems','renderMeta','renderBars','renderHome']) f.api.context[key]=()=>{};
 f.api.context.chartKeyText=()=>"C";
 return f;
}
for(const [name,edit] of [
 ['chord',chart=>{chart.bars[0].chord='Dm';chart.bars[0].manual=true;}],
 ['lyric',chart=>{chart.bars[0].lyrics='musician cue';chart.bars[0].lyrics_source='manual';}],
 ['barline',chart=>{chart.bars[1].start=2.2;}],
 ['repeat',chart=>{chart.bars[0].repeat_start=true;}],
 ['review',chart=>{chart.bars[0].transcription_review={bass:{events:[{start:0,end:1,midi:40}]}};}],
 ['transposition',chart=>{chart.key_offset=2;chart.bars[0].chord='D';}]
]) test(`full analysis retains a concurrent ${name} edit instead of replacing it`,async()=>{
 const f=fullRefreshFixture(),original=f.state.chart,pending=f.api.analyzeAudio();
 edit(original);const expected=JSON.stringify(original);
 f.finish().resolve({title:'input',duration:4,bars:[{start:0,chord:'F'},{start:2,chord:'Am'}]});
 await pending;
 assert.equal(f.state.chart,original);
 assert.equal(JSON.stringify(f.state.chart),expected);
 assert.equal(f.notices.at(-1),'The chart changed during analysis. Your edits were retained; run again to refresh.');
 assert.equal(f.state.isAnalyzing,false);
});
test('full refresh can safely carry an in-flight title edit into a fresh chart',async()=>{
 const f=fullRefreshFixture(),pending=f.api.analyzeAudio(),result={title:'input',duration:4,bars:[{start:0,chord:'F'}]};
 f.state.chart.title='New title';
 f.finish().resolve(result);await pending;
 assert.equal(f.state.chart,result);assert.equal(f.state.chart.title,'New title');
 assert.equal(f.errors.length,0);
});
