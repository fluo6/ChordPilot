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
