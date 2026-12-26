const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const runtimeServices = require("../../src/runtime/chordpilot-services");
const {
  buildAudioPreviewFilter,
  normalizeYoutubeUrl,
  safeFileName,
  shouldShowBackendLog
} = require("../../src/runtime/chordpilot-services");

function loadElectronExportHandler({ confirmResponse = 0, root = "/tmp/chordpilot-main-test", selections = [], generate, env, buildAudioPayload, cancelSave = false, scopeCurrent = ()=>true, onPdf = ()=>{}, verifyRelink, readSession, engineAvailability } = {}) {
  const handlers = new Map();
  const exportCalls = [];
  const chartExportCalls = [];
  const saveDialogs = [];
  const printCalls = [];
  const relinks = [];
  const prompts = [];
  let serviceOptions;
  const services = {
    cleanup() {},
    engineAvailability,
    buildAudioPayload(file) { return buildAudioPayload ? buildAudioPayload(file) : {path: file}; },
    relinkStudySources(...args) { relinks.push(args); },
    async readSessionFile(file, options) { return readSession(file,options); },
    async verifyRelinkStudySources(previous, chosen, hash, {shouldCommit}) {
      if (verifyRelink) await verifyRelink(chosen,hash);
      if (!shouldCommit()) return false;
      relinks.push([previous,chosen]);return true;
    },
    generateVocalPair: generate,
    async downloadYoutubeAudio() {
      return serviceOptions.ensureYoutubeTools();
    },
    async exportAudioTrack(payload) {
      exportCalls.push(payload);
      return payload;
    },
    async exportReviewedMelodyMidi(payload) { chartExportCalls.push(payload); return payload; },
    async exportChart(payload) {
      chartExportCalls.push(payload);
      return payload;
    }
  };
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { openDevTools() {}, send() {}, async executeJavaScript() { return scopeCurrent(); }, async printToPDF() { printCalls.push(true); onPdf(); return Buffer.from("%PDF-test"); } };
    }

    loadFile() {}
    isDestroyed() { return false; }
    static getAllWindows() { return []; }
  }
  const electron = {
    app: {
      isPackaged: false,
      getPath: () => root,
      whenReady: () => ({ then(callback) { callback(); } }),
      on() {},
      quit() {}
    },
    BrowserWindow: FakeBrowserWindow,
    Menu: { setApplicationMenu() {} },
    dialog: {
      async showMessageBox(_window, payload) {
        prompts.push(payload);
        return { response: confirmResponse };
      },
      async showSaveDialog(_window, payload) {
        saveDialogs.push(payload);
        return cancelSave ? { canceled: true } : { canceled: false, filePath: path.join(root, "export.wav") };
      },
      async showOpenDialog() {
        return selections.length ? { canceled: false, filePaths: [selections.shift()] } : { canceled: true, filePaths: [] };
      }
    },
    ipcMain: {
      handle(name, handler) { handlers.set(name, handler); },
      on(name, handler) { handlers.set(name, handler); }
    },
    nativeTheme: {}
  };
  const filename = path.resolve(__dirname, "../../src/main/main.js");
  const source = fs.readFileSync(filename, "utf8");
  const localRequire = (request) => {
    if (request === "electron") return electron;
    if (request === "../runtime/chordpilot-services") {
      return { ...runtimeServices, createChordPilotServices: (options) => { serviceOptions = options; return services; } };
    }
    if (request === "./youtube-setup") {
      return { createYoutubeSetup: () => ({ ensureReady: async (confirm) => await confirm(["YouTube downloader (yt-dlp)"]) ? { ytDlpPath: "ready" } : null }) };
    }
    return createRequire(filename)(request);
  };
  const runtimeProcess = env ? { ...process, env: { ...process.env, ...env } } : process;
  vm.runInNewContext(source, {
    require: localRequire,
    module: { exports: {} },
    exports: {},
    __dirname: path.dirname(filename),
    __filename: filename,
    process: runtimeProcess,
    console,
    setTimeout,
    clearTimeout
  }, { filename });
  return { handler: handlers.get("audio:exportTrack"), exportCalls, chartExportCalls, saveDialogs, printCalls, youtubeHandler: handlers.get("audio:downloadYoutube"), prompts, handlers, relinks, serviceOptions };
}

test("PDF export replaces only the chosen link and leaves the original recording alone", async t => {
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "chordpilot-pdf-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { handlers } = loadElectronExportHandler({ root });
  const recording = path.join(root, "original.wav");
  const selected = path.join(root, "export.wav");
  fs.writeFileSync(recording, "audio");
  fs.linkSync(recording, selected);
  await handlers.get("chart:export")({}, { chart: { title: "Test" }, format: "pdf", printRequest:"request-1" });
  assert.equal(fs.readFileSync(recording, "utf8"), "audio");
  assert.equal(fs.readFileSync(selected, "utf8"), "%PDF-test");
  assert.equal(fs.readdirSync(root).length, 2);
});

test("only the choosing window can apply its latest audio selection once", async () => {
  const {handlers, relinks} = loadElectronExportHandler({selections: ["first.wav", "second.wav"]});
  const choose = handlers.get("audio:choose"), relink = handlers.get("audio:relinkStudySources");
  const owner = {sender: {}};
  await choose(owner);
  await relink({sender: {}}, "missing.wav", "first.wav");
  await relink(owner, "missing.wav", "unselected.wav");
  await relink(owner, "missing.wav", "first.wav");
  await relink(owner, "missing.wav", "first.wav");
  await choose(owner);
  assert.equal(await choose(owner), null);
  await relink(owner, "missing.wav", "second.wav");
  assert.deepEqual(relinks, [["missing.wav", "first.wav"]]);
});

test("Electron asks for download/install confirmation and forwards cancellation", async () => {
  const accepted = loadElectronExportHandler();
  assert.equal((await accepted.youtubeHandler({}, "https://youtu.be/abc")).ytDlpPath, "ready");
  assert.deepEqual(Array.from(accepted.prompts[0].buttons), ["Download & Install", "Cancel"]);
  assert.equal(accepted.prompts[0].cancelId, 1);
  const cancelled = loadElectronExportHandler({ confirmResponse: 1 });
  assert.equal(await cancelled.youtubeHandler({}, "https://youtu.be/abc"), null);
});

test("runtime filename and backend-log helpers retain user-facing safeguards", () => {
  assert.equal(safeFileName("  a<>:\"/\\|?*b  "), "a-b");
  assert.equal(safeFileName("***", "fallback"), "-");
  assert.equal(shouldShowBackendLog("analysis: loading"), true);
  assert.equal(shouldShowBackendLog("Error in sitecustomize"), false);
});

test("runtime audio filters preserve pitch while compensating tempo", () => {
  assert.equal(buildAudioPreviewFilter(0, 1), "atempo=1.000000");
  assert.equal(buildAudioPreviewFilter(12, 1), "aresample=48000,asetrate=96000.000,aresample=48000,atempo=0.500000");
  assert.equal(buildAudioPreviewFilter(-12, 1), "aresample=48000,asetrate=24000.000,aresample=48000,atempo=2.000000");
  assert.match(buildAudioPreviewFilter(0, 9), /atempo=2/);
});

test("runtime YouTube normalization accepts supported hosts and rejects unsafe input", () => {
  assert.equal(normalizeYoutubeUrl("https://youtu.be/dQw4w9WgXcQ"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
  assert.equal(normalizeYoutubeUrl("https://youtube.com/watch?v=abc"), "https://www.youtube.com/watch?v=abc");
  assert.throws(() => normalizeYoutubeUrl("https://example.com/watch?v=abc"), /YouTube/);
  assert.throws(() => normalizeYoutubeUrl("https://youtube.com.evil.test/watch?v=abc"), /YouTube/);
  assert.throws(() => normalizeYoutubeUrl("javascript:alert(1)"), /YouTube/);
});

test("Electron audio export forwards renderer path aliases and preserves sourcePath callers", async () => {
  const { handler, exportCalls } = loadElectronExportHandler();

  await handler(null, { path: "opaque-renderer-source", label: "Mix" });
  await handler(null, { sourcePath: "legacy-source.wav", path: "ignored-alias", label: "Legacy" });

  assert.equal(exportCalls[0].sourcePath, "opaque-renderer-source");
  assert.equal(exportCalls[1].sourcePath, "legacy-source.wav");
});

test("only the active renderer cancels its local vocal job; completion is reported truthfully", async (t) => {
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "cp-cancel-main-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const starting = [];
  const { handlers } = loadElectronExportHandler({
    root, selections: ["old.json", "model.onnx", "old.json", "model.onnx"],
    generate(payload) {
      return new Promise((resolve) => starting.push({ payload, resolve }));
    },
  });
  const launch = handlers.get("session:importVocalPair");
  const cancel = handlers.get("session:cancelVocalGeneration");
  assert.equal(typeof cancel, "function");
  const owner = { sender: {} };
  const rival = { sender: {} };
  const waitForRun = async (n) => {
    for (let i = 0; starting.length < n && i < 80; i++) await new Promise((r) => setTimeout(r, 5));
    assert.equal(starting.length, n);
    return starting[n - 1];
  };
  assert.equal(await cancel(owner), false);
  const first = launch(owner, true);
  const run = await waitForRun(1);
  const marker = run.payload.cancelFile;
  assert.ok(marker.startsWith(root + path.sep));
  assert.notEqual(path.dirname(marker), root);
  assert.equal(fs.existsSync(marker), false);
  await assert.rejects(launch(rival, true), /already running/);
  assert.equal(await cancel(rival), false);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(await cancel(owner), true);
  assert.equal(fs.existsSync(marker), true);
  run.resolve({ ok: true, cancelled: true });
  assert.equal(await first, null);
  assert.equal(fs.existsSync(path.dirname(marker)), false);
  assert.equal(await cancel(owner), false);

  const second = launch(owner, true);
  const secondRun = await waitForRun(2);
  assert.notEqual(secondRun.payload.cancelFile, marker);
  assert.equal(fs.existsSync(secondRun.payload.cancelFile), false);
  assert.equal(await cancel(owner), true);
  secondRun.resolve({ ok: true, path: "already-committed.json" });
  assert.equal((await second).path, "already-committed.json");
  assert.equal(fs.existsSync(path.dirname(secondRun.payload.cancelFile)), false);
});

test("Electron file URLs encode sharps/percents/queries, chart export sanitizes titles, and CHORDPILOT_PYTHON keeps bundled ffmpeg", async () => {
  const { fileURLToPath } = require("node:url");
  const { handlers, saveDialogs, serviceOptions } = loadElectronExportHandler({
    env: { CHORDPILOT_PYTHON: "custom-python", CHORDPILOT_PYTHONHOME: "", CHORDPILOT_FFMPEG: "" }
  });
  const trickyPath = path.resolve("F#m 100% Live? 我是愤怒.mp3");
  const href = serviceOptions.toUrl(trickyPath);
  assert.equal(href.includes("#"), false);
  assert.equal(href.includes("?"), false);
  assert.equal(fileURLToPath(href), trickyPath);

  await handlers.get("chart:export")(null, { chart: { title: "F#m / Live: Part? 1" }, format: "musicxml" });
  const suggested = path.basename(saveDialogs[0].defaultPath);
  assert.equal(suggested, "F#m - Live- Part- 1.musicxml");
  assert.equal(path.dirname(saveDialogs[0].defaultPath), path.join(require("node:os").homedir(), "Desktop"));

  const configured = serviceOptions.pythonCandidates.find((c) => c.command === "custom-python");
  assert.ok(configured);
  assert.equal(configured.env.CHORDPILOT_FFMPEG, serviceOptions.env.CHORDPILOT_FFMPEG);
});

test("a superseded audio chooser cannot authorize a stale relink or erase the newer selection", async () => {
  let started, finish;
  const building = new Promise(resolve => started = resolve);
  const {handlers,relinks} = loadElectronExportHandler({selections:["slow.wav","new.wav"], buildAudioPayload(file) {
    if(file==="slow.wav")return new Promise(resolve=>{finish=resolve;started();});
    return {path:file};
  }});
  const event={sender:{}},choose=handlers.get("audio:choose"),relink=handlers.get("audio:relinkStudySources");
  const slow=choose(event);await building;
  assert.equal((await choose(event)).path,"new.wav");
  finish({path:"slow.wav"});assert.equal(await slow,null);
  await relink(event,"missing.wav","slow.wav");
  await relink(event,"missing.wav","new.wav");
  assert.deepEqual(relinks,[["missing.wav","new.wav"]]);
});

test("a later cancelled chooser invalidates a still-building audio selection", async () => {
  let started, finish;
  const building = new Promise(resolve => started = resolve);
  const {handlers,relinks} = loadElectronExportHandler({selections:["slow.wav"], buildAudioPayload() {
    return new Promise(resolve=>{finish=resolve;started();});
  }});
  const event={sender:{}},choose=handlers.get("audio:choose");
  const slow=choose(event);await building;
  assert.equal(await choose(event),null);
  finish({path:"slow.wav"});assert.equal(await slow,null);
  await handlers.get("audio:relinkStudySources")(event,"missing.wav","slow.wav");
  assert.deepEqual(relinks,[]);
});

test("cancelled native audio and chart exports never call the encoding services", async () => {
  const {handler,handlers,exportCalls,chartExportCalls}=loadElectronExportHandler({cancelSave:true});
  assert.equal(await handler({}, {path:"source.wav"}),null);
  assert.equal(await handlers.get("chart:export")({}, {chart:{title:"Test"},format:"txt"}),null);
  assert.deepEqual(exportCalls,[]);assert.deepEqual(chartExportCalls,[]);
});

test("a stale metadata failure cannot interrupt the newer chooser", async () => {
  let fail, started;
  const building = new Promise(resolve => { started = resolve; });
  const { handlers, relinks } = loadElectronExportHandler({
    selections: ["old.wav", "new.wav"],
    buildAudioPayload(file) {
      if (file === "old.wav") return new Promise((_, reject) => { fail = reject; started(); });
      return { path: file };
    }
  });
  const event = { sender: {} };
  const choose = handlers.get("audio:choose");
  const old = choose(event);
  await building;
  assert.equal((await choose(event)).path, "new.wav");
  fail(new Error("old file unavailable"));
  assert.equal(await old, null);
  await handlers.get("audio:relinkStudySources")(event, "missing.wav", "new.wav");
  assert.deepEqual(relinks, [["missing.wav", "new.wav"]]);
});

test("native PDF never prints the chart that replaces the requested project during the save dialog", async t => {
  const root = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "cp-pdf-stale-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const previous=path.join(root,"export.wav");fs.writeFileSync(previous,"preserve");
  const {handlers,printCalls}=loadElectronExportHandler({root,scopeCurrent:()=>false});
  assert.equal(await handlers.get("chart:export")({}, {chart:{title:"Old"},format:"pdf",printRequest:"request-1"}),null);
  assert.equal(printCalls.length,0);assert.equal(fs.readFileSync(previous,"utf8"),"preserve");
});
test("native PDF discards rendered bytes if scope changes during asynchronous printing", async t=>{
  const root=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"cp-pdf-print-race-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));let current=true;
  const previous=path.join(root,"export.wav");fs.writeFileSync(previous,"preserve");
  const {handlers,printCalls}=loadElectronExportHandler({root,scopeCurrent:()=>current,onPdf:()=>{current=false;}});
  assert.equal(await handlers.get("chart:export")({}, {chart:{title:"Old"},format:"pdf",printRequest:"request-2"}),null);
  assert.equal(printCalls.length,1);assert.equal(fs.readFileSync(previous,"utf8"),"preserve");
});

test('native chart, PDF and audio exports reject any known project input as destination', async t => {
 const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'cp-protect-project-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const input=path.join(root,'export.wav');fs.writeFileSync(input,'source');
 const other=path.join(root,'bass.wav');fs.writeFileSync(other,'bass');
 const {handlers,chartExportCalls,exportCalls,printCalls}=loadElectronExportHandler({root});
 for (const format of ['pdf','txt','csv','json','musicxml','midi']) {
  await assert.rejects(handlers.get('chart:export')({}, {chart:{title:'Song'},format,printRequest:'test',protectedPaths:[input]}),/different destination/);
 }
 await assert.rejects(handlers.get('audio:exportTrack')({}, {sourcePath:other,protectedPaths:[input]}),/different destination/);
 assert.equal(chartExportCalls.length,0);assert.equal(exportCalls.length,0);assert.equal(printCalls.length,0);
 assert.equal(fs.readFileSync(input,'utf8'),'source');
});
test('native chart format allow-list rejects unknown formats before opening save dialog', async ()=>{
 const {handlers,saveDialogs}=loadElectronExportHandler();
 await assert.rejects(handlers.get('chart:export')({}, {chart:{title:'Song'},format:'unknown'}),/Unsupported chart export/i);
 assert.equal(saveDialogs.length,0);
});

test("native relink cannot claim a selected path if the recording fails final byte verification",async()=>{
 const hash="a".repeat(64);
 const {handlers,relinks}=loadElectronExportHandler({selections:["new.wav"],buildAudioPayload:file=>({path:file,content_sha256:hash}),
   verifyRelink:async(file,expected)=>{assert.equal(file,"new.wav");assert.equal(expected,hash);throw Error("The selected recording changed.");}});
 const owner={sender:{}};
 await handlers.get("audio:choose")(owner);
 await assert.rejects(async()=>handlers.get("audio:relinkStudySources")(owner,"old.wav","new.wav"),/changed/);
 assert.deepEqual(relinks,[]);
});

test("a native relink superseded during final verification does not consume the new chooser",async()=>{
 let release,ready;
 const started=new Promise(resolve=>ready=resolve);
 const {handlers,relinks}=loadElectronExportHandler({selections:["old.wav","new.wav"],
   buildAudioPayload:file=>({path:file,content_sha256:"a".repeat(64)}),
   verifyRelink:async file=>{if(file==="old.wav")await new Promise(resolve=>{release=resolve;ready();});}});
 const owner={sender:{}},choose=handlers.get("audio:choose"),relink=handlers.get("audio:relinkStudySources");
 await choose(owner);
 const previous=relink(owner,"missing.wav","old.wav");await started;
 await choose(owner);release();assert.equal(await previous,false);
 assert.equal(await relink(owner,"missing.wav","new.wav"),true);
 assert.deepEqual(relinks,[["missing.wav","new.wav"]]);
});

test("native session open supersedes a pending audio relink even when the new dialog is cancelled",async()=>{
 let release,ready;
 const started=new Promise(resolve=>ready=resolve);
 const {handlers,relinks}=loadElectronExportHandler({selections:["old.wav"],
   buildAudioPayload:file=>({path:file,content_sha256:"a".repeat(64)}),
   verifyRelink:async()=>{await new Promise(resolve=>{release=resolve;ready();});}});
 const owner={sender:{}};
 await handlers.get("audio:choose")(owner);
 const previous=handlers.get("audio:relinkStudySources")(owner,"missing.wav","old.wav");await started;
 assert.equal(await handlers.get("session:open")(owner),null);
 release();
 assert.equal(await previous,false);
 assert.deepEqual(relinks,[]);
});

test("new native audio selection supersedes a session still verifying its recording",async()=>{
 let release,ready;
 const started=new Promise(resolve=>ready=resolve);
 const commits=[];
 const {handlers}=loadElectronExportHandler({selections:["new.wav"],
  readSession:async(file,{shouldCommit})=>{await new Promise(resolve=>{release=resolve;ready();});if(shouldCommit())commits.push(file);return {path:file,session:{}};}});
 const owner={sender:{}};
 const old=handlers.get("session:openPath")(owner,"old.json");await started;
 assert.equal((await handlers.get("audio:choose")(owner)).path,"new.wav");
 release(); assert.equal(await old,null);
 assert.deepEqual(commits,[]);
});

test("native PDF publication rejects a late alias to a protected source",async t=>{
 const root=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"cp-pdf-late-alias-"));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const source=path.join(root,'voice.wav'),dest=path.join(root,'export.wav');
 fs.writeFileSync(source,'source-intact');
 const {handlers}=loadElectronExportHandler({root});
 const write=fs.writeFileSync;
 t.mock.method(fs,'writeFileSync',(handle,...args)=>{
  const result=write(handle,...args);
  if(typeof handle==='number'&&!fs.existsSync(dest))fs.linkSync(source,dest);
  return result;
 });
 await assert.rejects(handlers.get('chart:export')({}, {chart:{title:'Song',lyrics:{source_path:source}},format:'pdf',printRequest:'test'}),/different destination/);
 assert.equal(fs.readFileSync(source,'utf8'),'source-intact');
 assert.equal(fs.readFileSync(dest,'utf8'),'source-intact');
 assert.ok(!fs.readdirSync(root).some(name=>name.endsWith('.part')));
});

test("reviewed contour chooser retains live project protection across old saved review and cancellation",async t=>{
 const root=fs.mkdtempSync(path.join(require("node:os").tmpdir(),"cp-active-review-"));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const live=path.join(root,"live.wav"),session=path.join(root,"old-session.json"),review=path.join(root,"old-review.json");
 fs.writeFileSync(live,"opaque-live");
 const {handlers,chartExportCalls}=loadElectronExportHandler({root,selections:[session,review]});
 await handlers.get("chart:exportReviewedMelodyMidi")({},"melody",null,undefined,[live]);
 assert.deepEqual(Array.from(chartExportCalls[0].protectedPaths),[live]);
 assert.equal(chartExportCalls[0].sessionPath,session);
 assert.equal(chartExportCalls[0].contourPath,review);
 for(const [selections,cancelSave] of [[[session],false],[[session,review],true]]){
  const cancelled=loadElectronExportHandler({root,selections,cancelSave});
  assert.equal(await cancelled.handlers.get("chart:exportReviewedMelodyMidi")({},"melody",null,undefined,[live]),null);
  assert.equal(cancelled.chartExportCalls.length,0);
 }
 assert.equal(fs.readFileSync(live,"utf8"),"opaque-live");
});

test("desktop engine configuration IPC only exposes validated flags and no paths",async()=>{
 const flags={'sheetsage2-refined':true,chordformer:false,chordmini:false,dettato:false,'moss-music-8b':false};
 let calls=0;
 const {handlers}=loadElectronExportHandler({engineAvailability:async()=>calls++===0?{ok:true,engines:{...flags,runner:"C:/private"}}:{ok:true,engines:{...flags,dettato:"C:/private"}}});
 const get=handlers.get("engine:availability");
 assert.deepEqual(JSON.parse(JSON.stringify(await get())),{ok:true,engines:flags});
 await assert.rejects(()=>get(),error=>/configuration/.test(error.message)&&!error.message.includes('private'));
});
