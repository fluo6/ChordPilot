const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript, plain } = require("./helpers/load-script");

function fixture(web = true) {
  const calls = [], statuses = [];
  let closed;
  const name = {textContent:""}, format={value:"wav"};
  const dialog={open:false,returnValue:"",showModal(){this.open=true;},
    addEventListener(event,cb){assert.equal(event,"close");closed=cb;},
    finish(value,selected="wav"){this.returnValue=value;format.value=selected;this.open=false;closed();}
  };
  const {exportAudioTrack}=loadScript("src/renderer/actions.js",["exportAudioTrack"],{
    window:{chordPilot:{isWebRuntime:web,async exportAudioTrack(source){calls.push(plain(source));return {format:source.format||"wav"};}}},
    document:{getElementById(id){return {webAudioExportDialog:dialog,webAudioExportFormat:format,webAudioExportName:name}[id];}},
    beginLoading(){return ()=>{};},setStatus(value){statuses.push(value);},showErrorDialog(...args){throw Error(args.join(" "));}
  });
  return {exportAudioTrack,dialog,name,format,calls,statuses};
}

test("browser track export waits for real format selection and passes the chosen format",async()=>{
  const f=fixture();const promise=f.exportAudioTrack({path:"bass-id",label:"Song - bass"});
  assert.equal(f.dialog.open,true);
  assert.equal(f.name.textContent,"Song - bass");
  assert.deepEqual(f.calls,[]);
  f.dialog.finish("export","flac");
  await promise;
  assert.deepEqual(f.calls,[{path:"bass-id",label:"Song - bass",format:"flac"}]);
});
test("browser export cancel performs no conversion or download",async()=>{
  const f=fixture();const promise=f.exportAudioTrack({path:"mix",label:"Mix"});
  assert.equal(f.dialog.open,true);
  f.dialog.finish("cancel");
  await promise;
  assert.deepEqual(f.calls,[]);
  assert.equal(f.statuses.at(-1),"Audio export cancelled");
});
test("desktop track export retains the OS native format chooser", async()=>{
  const f=fixture(false);await f.exportAudioTrack({path:"mix",label:"Mix"});
  assert.equal(f.dialog.open,false);
  assert.deepEqual(f.calls,[{path:"mix",label:"Mix"}]);
});

test("audio export supplies the saved fingerprint for original mix, not a derived or stem track",async()=>{
 const calls=[],hash="a".repeat(64);
 const {exportAudioTrack}=loadScript("src/renderer/actions.js",["exportAudioTrack"],{
  state:{audio:{path:"mix",content_sha256:hash},chart:{}},window:{chordPilot:{async exportAudioTrack(p){calls.push(plain(p));return {format:"wav"};}}},
  beginLoading:()=>()=>{},setStatus(){},showErrorDialog(){}
 });
 await exportAudioTrack({path:"mix"});await exportAudioTrack({path:"stem"});
 assert.equal(calls[0].expectedSourceHash,hash);assert.equal(calls[1].expectedSourceHash,undefined);
});

test("browser audio export vetoes an in-place stem take change after format choice and allows exact retry",async()=>{
 const stem={name:'bass',path:'bass-id',content_sha256:'a'.repeat(64)};
 const state={audio:{path:'main'},chart:{},stemPlayers:[{stem}]};let release,downloads=0;
 const loaded=loadScript('src/renderer/actions.js',['exportAudioTrack'],{
  state,StemManifest:require('../../src/renderer/stem-manifest'),
  window:{chordPilot:{isWebRuntime:true,async exportAudioTrack(source,current){
   await new Promise(r=>release=r);
   if(current()){downloads++;return {format:'wav'};}return null;}}},
  beginLoading(){return ()=>{};},setStatus(){},showErrorDialog(){assert.fail('Unexpected export failure');}
 });
 loaded.context.chooseWebAudioExportFormat=async()=>'wav';
 const run=()=>loaded.exportAudioTrack({path:'bass-id',label:'Bass'});
 const old=run();while(!release)await new Promise(r=>setImmediate(r));
 state.stemPlayers[0].stem={...stem,content_sha256:'b'.repeat(64)};release();await old;assert.equal(downloads,0);
 release=null;const next=run();while(!release)await new Promise(r=>setImmediate(r));release();await next;assert.equal(downloads,1);
});

test("retired original and stem export receipts are rejected before the format chooser",async()=>{
 const state={chart:{},audio:{path:"mix",content_sha256:"b".repeat(64)},stemPlayers:[{stem:{name:"bass",path:"bass",content_sha256:"b".repeat(64)}}]};let calls=0;const statuses=[];
 const api=loadScript("src/renderer/actions.js",["exportAudioTrack"],{state,window:{chordPilot:{isWebRuntime:true,exportAudioTrack(){calls++;}}},setStatus:t=>statuses.push(t)});
 api.context.chooseWebAudioExportFormat=async()=>{calls++;return "wav";};
 await api.exportAudioTrack({path:"mix",expectedSourceHash:"a".repeat(64)});
 await api.exportAudioTrack({path:"bass",expectedTrackHash:"a".repeat(64)});
 assert.equal(calls,0);assert.equal(statuses.length,2);assert.ok(statuses.every(t=>/take changed/i.test(t)));
});

test("native exports carry optional lyrics and active preview paths in the protected input set",async()=>{
 const calls=[];
 const state={sessionPath:"save.json",audio:{path:"mix.wav",coverPath:"cover.png"},
  chart:{source_path:"original.wav",lyrics:{source_path:"generated-vocals.wav"},stems:{stems:[{path:"bass.wav"}],extra_stems:[{path:"keys.wav"}]}},
  audioPreview:{path:"preview.wav",stems:{stems:[{path:"preview-bass.wav"}],extra_stems:[{path:"preview-keys.wav"}]}}};
 const {exportAudioTrack}=loadScript("src/renderer/actions.js",["exportAudioTrack"],{
  state,window:{chordPilot:{isWebRuntime:false,async exportAudioTrack(source){calls.push(plain(source));return {format:"wav"};}}},
  beginLoading:()=>()=>{},setStatus(){},showErrorDialog(){assert.fail("Unexpected export failure");}
 });
 await exportAudioTrack({sourcePath:"other.wav",path:"other.wav"});
 assert.deepEqual(new Set(calls[0].protectedPaths),new Set(["save.json","mix.wav","cover.png","original.wav","generated-vocals.wav","bass.wav","keys.wav","preview.wav","preview-bass.wav","preview-keys.wav"]));
});
