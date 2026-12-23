const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./helpers/load-script");

function fixture(action, method) {
  const state = { audio: { path: "old", name: "Old" }, chart: { title: "Old" }, sessionPath: "old.json", study: { dirty: true } };
  const notices = [], errors = [], jobs = [], pending = [];
  const elements = { youtubeUrlInput: { value: "https://youtu.be/abc" }, youtubeStartBtn: {}, youtubeSourceHint: {} };
  const api = loadScript("src/renderer/actions.js", [action], {
    state, elements, window: { chordPilot: { [method]: () => new Promise((resolve,reject) => pending.push({resolve,reject})) } },
    beginLoading: () => () => {}, setStatus: x => notices.push(x), showErrorDialog: (...x) => errors.push(x),
    clearLog() {}, renderMeta() {}, renderSourceInfo() {}, updateProjectIdentity() {}, renderHome() {}, renderStudy() {},
    studySaveToken: () => "same-content", rememberSession() {}, addJob: (...x) => jobs.push(x)
  });
  api.context.startProjectWithAudio = audio => { state.audio = audio; state.chart = null; };
  api.context.restoreSessionPayload = session => { state.audio = session.audio; state.chart = session.chart; };
  api.context.buildSessionPayload = () => ({ audio: state.audio, chart: state.chart });
  const switchProject = () => {
    state.audio = {path:"new",name:"New"}; state.chart = {title:"New"}; state.sessionPath = "new.json";
    state.study = {dirty:true}; notices.push("Session loaded");
  };
  return {state, api, pending, notices, errors, jobs, switchProject};
}

test("YouTube reports errors while applying the current download", async () => {
  const f = fixture("startFromYoutubeLink", "downloadYoutubeAudio");
  f.api.context.startProjectWithAudio = audio => {
    f.state.audio = audio;
    throw new Error("Cannot load recording");
  };
  const opening = f.api.startFromYoutubeLink();
  f.pending[0].resolve({path: "new"});
  await opening;
  assert.deepEqual(f.errors, [["YouTube Download Error", "Cannot load recording"]]);
});

test("metadata reports errors rendering the updated source", async () => {
  const f = fixture("lookupSourceMetadata", "lookupMetadata");
  f.api.context.renderMeta = () => { throw new Error("Cannot display metadata"); };
  const lookup = f.api.lookupSourceMetadata();
  f.pending[0].resolve({title: "Updated"});
  await lookup;
  assert.deepEqual(f.errors, [["Metadata Error", "Cannot display metadata"]]);
});

for (const action of ["openSession", "openSessionPath"]) {
  test(`${action}: report a failure while installing the chosen session`, async () => {
    const f = fixture(action, action);
    f.api.context.restoreSessionPayload = session => {
      f.state.audio = session.audio;
      throw new Error("Invalid chart");
    };
    const opening = f.api[action]("broken.json");
    f.pending[0].resolve({path: "broken.json", session: {audio: {path: "new"}}});
    await opening;
    assert.deepEqual(f.errors, [["Open Session Error", "Invalid chart"]]);
  });
}

for (const [action,method,answer] of [
  ["startFromYoutubeLink","downloadYoutubeAudio",{path:"late",name:"Late"}],
  ["lookupSourceMetadata","lookupMetadata",{title:"Wrong title",artist:"Wrong artist"}],
  ["openSession","openSession",{path:"late.json",session:{audio:{path:"late"},chart:{title:"Late"}}}],
  ["openSessionPath","openSessionPath",{path:"late.json",session:{audio:{path:"late"},chart:{title:"Late"}}}],
  ["saveSession","saveSession",{path:"late.json"}]
]) {
  test(`${action}: completion must not modify a replacement project`, async () => {
    const f = fixture(action, method);
    const run = f.api[action](action === "openSessionPath" ? "old.json" : undefined);
    f.switchProject();
    const before = f.state.audio, chart = f.state.chart;
    f.pending[0].resolve(answer); await run;
    assert.equal(f.state.audio,before); assert.equal(f.state.chart,chart);
    assert.equal(f.state.sessionPath,"new.json"); assert.equal(f.state.study.dirty,true);
    assert.equal(f.notices.at(-1),"Session loaded"); assert.deepEqual(f.errors,[]);
  });
  test(`${action}: old errors must not interrupt a replacement project`, async () => {
    const f = fixture(action, method);
    const run = f.api[action](action === "openSessionPath" ? "old.json" : undefined);
    f.switchProject(); f.pending[0].reject(Error("old error")); await run;
    assert.equal(f.notices.at(-1),"Session loaded"); assert.deepEqual(f.errors,[]);
  });
}

test("a second recent-session selection supersedes an earlier unresolved selection", async () => {
 const f=fixture("openSessionPath","openSessionPath");
 const first=f.api.openSessionPath("first.json"), second=f.api.openSessionPath("second.json");
 f.pending[0].resolve({path:"first.json",session:{audio:{path:"first"},chart:{title:"First"}}}); await first;
 assert.equal(f.state.sessionPath,"old.json");
 f.pending[1].resolve({path:"second.json",session:{audio:{path:"second"},chart:{title:"Second"}}}); await second;
 assert.equal(f.state.sessionPath,"second.json"); assert.equal(f.state.chart.title,"Second");
});

test("web audio format prompt cannot reopen before the previous close event is delivered",async()=>{
 const listeners=new Set(),dialog={open:false,returnValue:'',showModal(){this.open=true;},
  addEventListener(_type,fn){listeners.add(fn);},removeEventListener(_type,fn){listeners.delete(fn);}};
 const format={value:'wav'},name={textContent:''};
 const {chooseWebAudioExportFormat}=loadScript('src/renderer/actions.js',['chooseWebAudioExportFormat'],{
  document:{getElementById:id=>({webAudioExportDialog:dialog,webAudioExportFormat:format,webAudioExportName:name}[id])}
 });
 const first=chooseWebAudioExportFormat('first');
 dialog.open=false;dialog.returnValue='export';format.value='mp3';
 const second=chooseWebAudioExportFormat('second');
 for(const fn of [...listeners]){listeners.delete(fn);fn();}
 assert.equal(await first,'mp3');assert.equal(await second,null);
 assert.equal(name.textContent,'first');
 const third=chooseWebAudioExportFormat('third');dialog.open=false;dialog.returnValue='export';format.value='flac';
 for(const fn of [...listeners]){listeners.delete(fn);fn();}
 assert.equal(await third,'flac');
});
