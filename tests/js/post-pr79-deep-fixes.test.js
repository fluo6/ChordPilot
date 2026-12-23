const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const vm = require("node:vm");
const { createStorage } = require("../../src/web/storage");
const { createSerialQueue, createLogBroker } = require("../../src/web/work-queue");
const { createWebApp } = require("../../src/web/app");

async function startServer(t, serviceOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-pr80-"));
  const storage = createStorage({ root: path.join(root, "data"), cacheRoot: path.join(root, "data", "cache") });
  storage.initialize();
  const queue = createSerialQueue();
  const logBroker = createLogBroker();
  const app = createWebApp({
    storage,
    queue,
    logBroker,
    rendererRoot: path.resolve(__dirname, "../../src/renderer"),
    services: {
      analyze: async () => ({ title: "Analyzed", bars: [], tempo: 120, time_signature: "4/4" }),
      prepareStems: async () => ({ ok: true, stems: [] }),
      exportAudioTrack: async () => {},
      ...serviceOverrides
    }
  });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, storage, queue, baseUrl: `http://127.0.0.1:${port}` };
}

async function postJson(baseUrl, pathname, payload) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
  return { status: res.status, body: await res.json() };
}

test("storage.summary ignores vanished ENOENT entries during concurrent writes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-enoent-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storage = createStorage({ root: path.join(root, "data"), cacheRoot: path.join(root, "data", "cache") });
  storage.initialize();
  const cacheDir = path.join(root, "data", "cache", "analysis");
  fs.mkdirSync(cacheDir, { recursive: true });
  const ghost = path.join(cacheDir, "vanishing.tmp");
  fs.writeFileSync(ghost, "x");

  const origLstat = fs.lstatSync;
  fs.lstatSync = function patchedLstat(target, ...rest) {
    if (path.resolve(String(target)) === path.resolve(ghost)) {
      const err = new Error("ENOENT");
      err.code = "ENOENT";
      throw err;
    }
    return origLstat.call(this, target, ...rest);
  };
  try {
    const summary = storage.summary();
    assert.equal(summary.analysis.count, 0);
  } finally {
    fs.lstatSync = origLstat;
  }
});

test("relinkSavedStems rejects if the saved session is deleted while verifying target audio", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-relink-race-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storage = createStorage({ root: path.join(root, "data"), cacheRoot: path.join(root, "data", "cache") });
  storage.initialize();
  const srcA = path.join(root, "a.wav");
  const srcB = path.join(root, "b.wav");
  fs.writeFileSync(srcA, Buffer.from("RIFF0000WAVEfmt "));
  fs.writeFileSync(srcB, Buffer.from("RIFF0000WAVEfmt "));
  const mediaA = await storage.registerExisting({ sourcePath: srcA, name: "a.wav", kind: "source" });
  const mediaB = await storage.registerExisting({ sourcePath: srcB, name: "b.wav", kind: "source" });
  const hash = crypto.createHash("sha256").update(Buffer.from("RIFF0000WAVEfmt ")).digest("hex");
  const saved = await storage.saveSession({
    app: "ChordPilot",
    version: 1,
    savedAt: new Date().toISOString(),
    audio: { id: mediaA.id, name: "a.wav", content_sha256: hash },
    chart: { title: "Song", tempo: 120, time_signature: "4/4", bars: [{ start: 0, end: 2, chord: "C" }] }
  });
  fs.unlinkSync(mediaA.path);

  // Delete the session right as relinkSavedStems opens the target media for hashing.
  const origCreateReadStream = fs.createReadStream;
  let deleted = false;
  fs.createReadStream = function patchedStream(target, ...rest) {
    if (!deleted && path.resolve(String(target)) === path.resolve(mediaB.path)) {
      deleted = true;
      storage.deleteSession(saved.id);
    }
    return origCreateReadStream.call(this, target, ...rest);
  };
  try {
    await assert.rejects(
      () => storage.relinkSavedStems(saved.id, mediaB.id),
      err => err.code === "INVALID_STUDY" && /Saved session is unavailable/.test(err.message)
    );
  } finally {
    fs.createReadStream = origCreateReadStream;
  }
});

test("prepare-stems and analyze reject non-source media IDs, and prepare-stems maps failures to 422", async (t) => {
  const srv = await startServer(t, {
    prepareStems: async () => { throw new Error("Demucs crashed at C:\\secret\\path\\song.wav"); }
  });
  const wav = path.join(srv.root, "tone.wav");
  fs.writeFileSync(wav, Buffer.from("RIFF0000WAVEfmt "));
  const stem = await srv.storage.registerExisting({ sourcePath: wav, name: "bass.wav", kind: "stem" });
  const source = await srv.storage.registerExisting({ sourcePath: wav, name: "song.wav", kind: "source" });

  const badAnalyze = await postJson(srv.baseUrl, "/api/analyze", { mediaId: stem.id });
  assert.equal(badAnalyze.status, 400);
  assert.equal(badAnalyze.body.error.code, "INVALID_STUDY");

  const badStems = await postJson(srv.baseUrl, "/api/prepare-stems", { mediaId: stem.id });
  assert.equal(badStems.status, 400);
  assert.equal(badStems.body.error.code, "INVALID_STUDY");

  const failedStems = await postJson(srv.baseUrl, "/api/prepare-stems", { mediaId: source.id });
  assert.equal(failedStems.status, 422);
  assert.equal(failedStems.body.error.code, "STEM_PREPARATION_FAILED");
  assert.equal(JSON.stringify(failedStems.body).includes("secret"), false);
});

test("audio export returns 404 when source media vanishes mid-export", async (t) => {
  let srv;
  let source;
  srv = await startServer(t, {
    exportAudioTrack: async () => {
      fs.unlinkSync(source.path);
      throw new Error("ffmpeg ENOENT");
    }
  });
  const wav = path.join(srv.root, "vanish.wav");
  fs.writeFileSync(wav, Buffer.from("RIFF0000WAVEfmt "));
  source = await srv.storage.registerExisting({ sourcePath: wav, name: "vanish.wav", kind: "source" });

  const res = await postJson(srv.baseUrl, "/api/exports/audio", { mediaId: source.id, format: "wav" });
  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, "MEDIA_NOT_FOUND");
});

test("web-session-dialog refreshes stale sessions on mutation error without leaking details", async () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/web-session-dialog.js"), "utf8");
  const makeEl = (tag = "div") => {
    const listeners = {};
    const el = {
      tagName: tag.toUpperCase(),
      hidden: false,
      disabled: false,
      textContent: "",
      innerHTML: "",
      value: "",
      children: [],
      attrs: {},
      open: false,
      setAttribute(k, v) { this.attrs[k] = v; },
      removeAttribute(k) { delete this.attrs[k]; },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      removeEventListener(type, fn) { listeners[type] = (listeners[type] || []).filter(f => f !== fn); },
      async click() { for (const fn of listeners.click || []) await fn({ target: el, preventDefault() {} }); },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); return node; },
      querySelectorAll(sel) {
        const out = [];
        const walk = (n) => {
          for (const c of n.children || []) {
            if (sel === "button" && c.tagName === "BUTTON") out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      },
      showModal() { this.open = true; },
      close() { this.open = false; },
      focus() {}
    };
    return el;
  };
  const ids = {
    webSessionDialog: makeEl("dialog"),
    webSessionList: makeEl("div"),
    webSessionEmpty: makeEl("p"),
    webSessionImportButton: makeEl("button"),
    webSessionImport: makeEl("input"),
    webSessionCancel: makeEl("button"),
    webStorageSummary: makeEl("div"),
    webStorageError: makeEl("p"),
    webClearAnalysis: makeEl("button"),
    webClearModels: makeEl("button"),
    webClearAll: makeEl("button")
  };
  const win = { confirm: () => true };
  const ctx = vm.createContext({
    window: win,
    document: {
      activeElement: null,
      getElementById: id => ids[id] || null,
      createElement: tag => makeEl(tag)
    }
  });
  vm.runInContext(source, ctx);
  let refreshed = 0;
  const pending = win.chordPilotSessionDialog.choose({
    sessions: [{ id: "s1", title: "Gone Song" }],
    storage: {},
    queue: {},
    onDelete: async () => { throw new Error("Saved session not found."); },
    onRefresh: async () => {
      refreshed += 1;
      return { sessions: [], storage: {}, queue: {} };
    }
  });
  const deleteBtn = ids.webSessionList.querySelectorAll("button").find(b => b.textContent === "Delete");
  await deleteBtn.click();
  assert.equal(refreshed, 1);
  assert.equal(ids.webSessionEmpty.hidden, false);
  assert.equal(ids.webStorageError.hidden, false);
  assert.equal(ids.webStorageError.textContent, "Could not update server storage. Please try again.");
  await ids.webSessionCancel.click();
  await pending;
});

test("prepareChartPrint rejects hidden preview and resets printing; stale restore rAF cannot clobber new print", async () => {
  const wsSource = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/chart-workspace.js"), "utf8")
    .split("(function initializeChartWorkspace(){")[0];
  const layoutSource = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/chart-layout.js"), "utf8");
  const rafs = new Map();
  let nextRaf = 1;
  let previewRenders = 0;
  const fakeEl = () => ({
    value: "", disabled: false, dataset: {}, style: { setProperty() {}, getPropertyValue: () => "" },
    children: [], setAttribute() {}, removeAttribute() {}
  });
  const state = { chart: { bars: [{}] }, chartRenderer: "ireal", selectedIndex: 0 };
  const elements = {
    chartPreview: { clientWidth: 0, style: { setProperty() {}, getPropertyValue: () => "" } },
    editorView: fakeEl()
  };
  const ctx = vm.createContext({
    state,
    elements,
    window: {},
    document: {
      fonts: { ready: Promise.resolve() },
      getElementById: () => fakeEl(),
      querySelectorAll: () => [],
      createElement: () => fakeEl(),
      head: { append() {} }
    },
    localStorage: { setItem() {}, getItem() { return null; } },
    hasChart: () => true,
    renderChartPreview: () => { previewRenders += 1; },
    requestAnimationFrame: cb => { const id = nextRaf++; rafs.set(id, cb); return id; },
    cancelAnimationFrame: id => { rafs.delete(id); },
    setTimeout,
    clearTimeout
  });
  vm.runInContext(wsSource, ctx);
  vm.runInContext(layoutSource, ctx);

  // Hidden #chartPreview must fail clearly without entering print mode.
  await assert.rejects(() => ctx.prepareChartPrint(), /Open the Charts panel before exporting a PDF/);
  assert.equal(vm.runInContext("chartWorkspace.printing", ctx), false);

  // If print fails mid-way (e.g. alphaTab error), printing state is reset.
  elements.chartPreview.clientWidth = 800;
  ctx.prepareAlphaTabPrint = async () => { throw new Error("score error"); };
  await assert.rejects(() => ctx.prepareChartPrint(), /score error/);
  assert.equal(vm.runInContext("chartWorkspace.printing", ctx), false);

  // A pending restore rAF scheduled by setCompactChartPrinting(false) is cancelled on re-entering print.
  ctx.setCompactChartPrinting(true);
  ctx.setCompactChartPrinting(false);
  assert.equal(rafs.size, 1);
  previewRenders = 0;
  ctx.setCompactChartPrinting(true);
  assert.equal(rafs.size, 0);
  assert.equal(previewRenders, 0);
});

test("exportChart edited melody pre-check requires chart.melody.ok and PDF export cancels on leaving Charts view", async () => {
  const actionsSource = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/actions.js"), "utf8");
  assert.match(actionsSource, /!state\.chart\.melody\?\.ok \|\| !\[/);
  assert.match(actionsSource, /\(state\.currentView === undefined \|\| state\.currentView === 'song'\)/);
  assert.match(actionsSource, /\(state\.editorPanel === undefined \|\| state\.editorPanel === 'table'\)/);

  const alphaSource = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/alphatab-renderer.js"), "utf8");
  assert.match(alphaSource, /while\(stillCurrent\(\)&&\['bass','drums','melody'\]\.includes\(state\.chartRenderer\)\)/);
  assert.match(alphaSource, /if\(width>0&&width!==current\.width\)\{current\.width=width;renderAlphaTabChartPreview\(\);\}/);
});
