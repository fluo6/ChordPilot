const test=require("node:test"),assert=require("node:assert/strict"),fs=require("node:fs"),vm=require("node:vm"),path=require("node:path");
const {loadScript}=require("./helpers/load-script");
function fixture(){
 const noop=()=>{},audio={path:"old",name:"Old"},chart={duration:2,bars:[{start:0}],stems:{ok:true,stems:[{name:"drums",id:"d",url:"d",path:"d"},{name:"vocals",id:"v",url:"v",path:"v"}]}};
 const state={audio,chart,selectedIndex:0,jobs:[],study:{},isAnalyzing:false};const calls=[];
 const hold=(...args)=>new Promise((resolve,reject)=>calls.push({args,resolve,reject}));
 const bridge={isWebRuntime:true,analyze:hold,analyzeDrums:hold,analyzeMelody:hold,prepareStems:hold,analyzeStructure:hold};
 const SongStructure={ensure:()=>true,valid:()=>true,project:noop};
 chart.structure={analysis:{},display_mode:'roles'};
 const api=loadScript("src/renderer/actions.js",["runAnalysisWithOptions","analyzeAudio","abandonRendererAnalysis"],{
 state,AbortController,window:{chordPilot:bridge},StemManifest:require("../../src/renderer/stem-manifest"),SongStructure,elements:{analysisModeInput:{value:"fast"}},
 hasChart:()=>true,syncMetaToState:noop,openEditorPanel:noop,appendLog:noop,addJob:()=>({}),finishJob:noop,setStatus:noop,
 setAnalysisActive:active=>state.isAnalyzing=active,updateButtons:noop,renderBars:noop,renderHome:noop,renderStems:noop,renderSongStructureControls:noop,
 clearLog:noop,collectAnalysisOptions:()=>({}),showErrorDialog:()=>assert.fail("old error surfaced")});
 for(const file of ["drum-actions.js","melody-actions.js","song-structure-ui.js"])vm.runInContext(fs.readFileSync(path.join(__dirname,"../../src/renderer",file),"utf8"),api.context);
 api.context.renderSongStructureControls=noop;
 return {...api,state,calls};
}
for(const name of ["runAnalysisWithOptions","analyzeAudio","runDrumJob","runMelodyJob","refreshSongStructure","prepareDrumStems","prepareMelodyStems"])test(`replacing project abandons pending ${name}; late old completion cannot unlock new analysis`,async()=>{
 const f=fixture();const old=f.context[name]();const first=f.calls[0];assert.ok(first.args.at(-1)?.signal instanceof AbortSignal);
 f.abandonRendererAnalysis();assert.ok(first.args.at(-1).signal.aborted);assert.equal(f.state.isAnalyzing,false);
 f.state.audio={path:"new",name:"New"};f.state.chart={bars:[{start:0}],duration:2};
 const newJob=f.runAnalysisWithOptions({},"new","new");assert.equal(f.calls.length,2);
 first.reject(Error("aborted"));await old;assert.equal(f.state.isAnalyzing,true);
 f.calls[1].resolve({ok:true});await newJob;assert.equal(f.state.isAnalyzing,false);
});

test("native navigation retains existing single analysis gate rather than launching overlapping native work",async()=>{
 const f=fixture();f.context.window.chordPilot.isWebRuntime=false;
 const old=f.runAnalysisWithOptions({},"old","old");f.abandonRendererAnalysis();assert.equal(f.state.isAnalyzing,true);
 f.state.audio={path:"new"};f.state.chart={bars:[]};
 await f.runAnalysisWithOptions({},"new","new");assert.equal(f.calls.length,1);
 f.calls[0].resolve({ok:true});await old;assert.equal(f.state.isAnalyzing,false);
});
