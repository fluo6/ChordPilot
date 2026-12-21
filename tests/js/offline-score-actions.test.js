const test=require('node:test'),assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
const StemManifest=require('../../src/renderer/stem-manifest');
const element=tag=>({tag,children:[],append(...items){this.children.push(...items)},setAttribute(){},addEventListener(){}});
test('missing source disables melody analysis without disabling score presentation',()=>{
 const state={audio:{path:'missing',exists:false},chart:{melody:{ok:true},stems:{ok:true,stems:[{name:'vocals',path:'vocals.wav'}]}}};
 const host=element('div');
 loadScript('src/renderer/melody-view.js',['melodyControls'],{state,document:{createElement:element,createTextNode:String},StemManifest,hasVocalStem:()=>true,analyzeMelody(){}}).melodyControls(host);
 const controls=host.children[0].children,buttons=controls.filter(x=>x.tag==='button');
 assert.equal(buttons.length,2);assert.ok(buttons.every(x=>x.disabled));assert.ok(controls.filter(x=>x.tag==='label').flatMap(x=>x.children).filter(x=>x.tag==='input'||x.tag==='select').every(x=>!x.disabled));
});
test('missing source disables both drum analysis and refresh',()=>{
 const state={audio:{path:'missing',exists:false},chart:{drums:{ok:true}}};const host=element('div');
 loadScript('src/renderer/drum-view.js',['drumControls'],{state,document:{createElement:element},hasDrumStem:()=>true,hasChart:()=>true}).drumControls(host);
 const buttons=host.children[0].children.filter(x=>x.tag==='button');assert.equal(buttons.length,2);assert.ok(buttons.every(x=>x.disabled));
});
for(const kind of ['Melody','Drums'])test(`direct ${kind} action does not start on a missing-source path`,async()=>{
 const state={audio:{path:'missing',exists:false},chart:{bars:[{}]}};let calls=0;const nop=()=>{};
 const name='analyze'+kind;
 const api=loadScript('src/renderer/'+(kind==='Melody'?'melody':'drum')+'-actions.js',[name],{state,StemManifest,hasChart:()=>true,window:{chordPilot:{[name]:async()=>{calls++;return {ok:true,events:[]}}}},setAnalysisActive:nop,updateButtons:nop,renderBars:nop,addJob:nop,finishJob:nop,appendLog:nop,setStatus:nop,showErrorDialog:nop,renderHome:nop,renderStems:nop});
 await api[name]();assert.equal(calls,0);
});
