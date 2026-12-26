const assert = require("node:assert/strict");
const test = require("node:test");

const { loadScript, plain } = require("./helpers/load-script");

function response(payload, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => payload,
    blob: async () => ({ payload })
  };
}

function makeElement(tagName = "div") {
  const listeners = new Map();
  return {
    tagName: tagName.toUpperCase(),
    children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); return child; },
    addEventListener(type, listener, options = {}) {
      const entries = listeners.get(type) || [];
      entries.push({ listener, once: Boolean(options?.once) });
      listeners.set(type, entries);
    },
    removeEventListener(type, listener) {
      if (!listener) {
        listeners.delete(type);
        return;
      }
      const entries = (listeners.get(type) || []).filter((entry) => entry.listener !== listener);
      if (entries.length) listeners.set(type, entries);
      else listeners.delete(type);
    },
    dispatch(type, event = {}) {
      const entries = [...(listeners.get(type) || [])];
      entries.forEach((entry) => {
        entry.listener({ target: this, preventDefault() {}, ...event });
        if (entry.once) this.removeEventListener(type, entry.listener);
      });
    },
    click() {
      this.clicked = true;
      if (this.clickError) throw this.clickError;
      this.dispatch("click");
    },
    focus() { this.focused = true; },
    remove() { this.removed = true; },
    setAttribute(name, value) { this[name] = value; },
    getAttribute(name) { return this[name]; },
    textContent: "",
    value: "",
    style: {},
    files: []
  };
}

function bridgeEnvironment(overrides = {}) {
  const created = [];
  const anchors = [];
  const document = {
    body: makeElement("body"),
    activeElement: makeElement("button"),
    createElement(tagName) {
      const element = makeElement(tagName);
      created.push(element);
      if (tagName === "a") anchors.push(element);
      overrides.onCreate?.(element, tagName);
      return element;
    },
    getElementById() { return null; }
  };
  const eventSource = {
    closed: false,
    close() { this.closed = true; },
    addEventListener(type, callback) { this.listener = { type, callback }; }
  };
  const calls = [];
  class TestFormData {
    constructor() { this.entries = []; }
    append(name, value) { this.entries.push([name, value]); }
  }
  const window = {
    document,
    EventSource: function EventSource(url) { eventSource.url = url; return eventSource; },
    alert(message) { window.alerts.push(message); },
    alerts: [],
    URL: {
      createObjectURL(blob) { window.createdBlob = blob; return "blob:download"; },
      revokeObjectURL(url) { window.revoked = url; }
    },
    setTimeout(callback) { callback(); return 1; },
    clearTimeout() {},
    ...overrides.window
  };
  const fetch = overrides.fetch || (async (url, init = {}) => {
    calls.push([url, init]);
    return response({});
  });
  const loaded = loadScript("src/renderer/web-bridge.js", [], {
    window,
    document,
    fetch,
    FormData: TestFormData,
    EventSource: window.EventSource,
    Blob,
    URL: window.URL,
    setTimeout: window.setTimeout,
    clearTimeout: window.clearTimeout
  });
  return { bridge: window.chordPilot, calls, eventSource, created, anchors, window, document, ...loaded };
}

test("analyze translates renderer audio references into media IDs", async () => {
  const runtime = bridgeEnvironment({
    fetch: async (url, init) => {
      runtime.calls.push([url, init]);
      return response({ chart: { bars: [] } });
    }
  });

  await runtime.bridge.analyze("6d11c6ec-76ce-4a9f-b874-bdfcf9c4213c", "fast", { known_key: "D" });
  assert.deepEqual(plain(runtime.calls[0]), ["/api/analyze", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mediaId: "6d11c6ec-76ce-4a9f-b874-bdfcf9c4213c", mode: "fast", options: { known_key: "D" } })
  }]);
});

test("range analysis sends semantic sources and opaque media IDs without local paths", async () => {
  let body;
  const runtime = bridgeEnvironment({ fetch: async (url, init) => {
    assert.equal(url, "/api/analyze-range"); body = JSON.parse(init.body);
    return response({ result: { chord: "C/E" } });
  } });
  const result = await runtime.bridge.analyzeRange({ audioPath: "source-id", sources: ["bass", "other"], start: .2, end: .8, options: { song_key: "C" }, expectedStemIds: { bass: "a", other: "b" }, requestedTakeHashes:{bass:"a".repeat(64)}, sourcePaths: { bass: "/untrusted.wav" } });
  assert.equal(result.chord, "C/E");
  assert.equal(body.mediaId, "source-id");
  assert.deepEqual(body.sources, ["bass", "other"]);
  assert.equal(body.sourcePaths, undefined);
  assert.deepEqual(body.expectedStemIds, { bass: "a", other: "b" });
  assert.deepEqual(body.requestedTakeHashes,{bass:"a".repeat(64)});
});

test("onBackendLog closes EventSource when unsubscribed", () => {
  const { bridge, eventSource } = bridgeEnvironment();
  const unsubscribe = bridge.onBackendLog(() => {});
  unsubscribe();
  assert.equal(eventSource.url, "/api/events");
  assert.equal(eventSource.closed, true);
});

test("web bridge preserves an existing Electron preload bridge", () => {
  const electronBridge = { chooseAudio() {} };
  const { window } = bridgeEnvironment({ window: { chordPilot: electronBridge } });
  assert.equal(window.chordPilot, electronBridge);
});

test("web bridge exposes the complete preload method surface", () => {
  const { bridge } = bridgeEnvironment();
  assert.deepEqual(Object.keys(bridge).sort(), [
    "analyze",
    "analyzeDrums",
    "analyzeMelody",
    "analyzeRange",
    "analyzeStructure",
    "chooseAudio",
    "clearCache",
    "deleteSession",
    "downloadSavedSession",
    "downloadYoutubeAudio",
    "engineAvailability",
    "exportAudioTrack",
    "exportChart",
    "isWebRuntime",
    "lookupMetadata",
    "onBackendLog",
    "openSession",
    "openSessionPath",
    "prepareStems",
    "processAudio",
    "relinkSavedStems",
    "saveSession",
    "showMessage",
    "storageSummary"
  ]);
});

test('melody bridge sends opaque media ID and explicit force only',async()=>{
  const runtime=bridgeEnvironment({fetch:async(url,init)=>{runtime.calls.push([url,init]);return response({result:{ok:true,events:[]}});}});
  await runtime.bridge.analyzeMelody({audioPath:'media-id',force:true,sourcePaths:{vocals:'private.wav'}});
  assert.equal(runtime.calls[0][0],'/api/analyze-melody');
  assert.deepEqual(JSON.parse(runtime.calls[0][1].body),{mediaId:'media-id',force:true});
});

test("web storage bridge uses same-origin management APIs and returns their public shape", async () => {
  const runtime = bridgeEnvironment({
    fetch: async (url, init = {}) => {
      runtime.calls.push([url, init]);
      if (url === "/api/storage") return response({ storage: { media: { count: 1, bytes: 4 } }, queue: { active: 0, queued: 0, closing: false } });
      if (url.includes("/api/sessions/")) return response({ deleted: true, storage: { sessions: { count: 0, bytes: 0 } } });
      return response({ cleared: "analysis", storage: { analysis: { count: 0, bytes: 0 } }, queue: { active: 0, queued: 0, closing: false } });
    }
  });

  assert.deepEqual(plain(await runtime.bridge.storageSummary()), {
    storage: { media: { count: 1, bytes: 4 } }, queue: { active: 0, queued: 0, closing: false }
  });
  assert.equal((await runtime.bridge.deleteSession("session id")).deleted, true);
  assert.equal((await runtime.bridge.clearCache("analysis")).cleared, "analysis");
  assert.deepEqual(plain(runtime.calls.map(([url, init]) => [url, init.method || "GET"])), [
    ["/api/storage", "GET"],
    ["/api/sessions/session%20id", "DELETE"],
    ["/api/storage/cache/analysis", "DELETE"]
  ]);
});

test("chooseAudio returns null when the file picker is cancelled", async () => {
  const { bridge, created } = bridgeEnvironment();
  const choosing = bridge.chooseAudio();
  const picker = created.find((element) => element.tagName === "INPUT");
  picker.dispatch("change");
  assert.equal(await choosing, null);
});

test("chooseAudio handles the browser file input cancel event", async () => {
  const { bridge, created } = bridgeEnvironment();
  const choosing = bridge.chooseAudio();
  const picker = created.find((element) => element.tagName === "INPUT");
  picker.dispatch("cancel");
  const result = await Promise.race([
    choosing,
    new Promise((_, reject) => setTimeout(() => reject(new Error("file picker did not settle")), 50))
  ]);
  assert.equal(result, null);
});

test("chooseAudio uploads one selected file and uses its opaque ID as path", async () => {
  const file = { name: "song.wav" };
  const runtime = bridgeEnvironment({
    fetch: async (url, init) => {
      runtime.calls.push([url, init]);
      return response({ audio: { id: "media-opaque", name: "song.wav", url: "/api/media/media-opaque" } });
    }
  });
  const choosing = runtime.bridge.chooseAudio();
  const picker = runtime.created.find((element) => element.tagName === "INPUT");
  assert.equal(picker.accept, ".mp3,.wav,.aif,.aiff,.flac,.m4a");
  picker.files = [file];
  picker.dispatch("change");
  const audio = await choosing;
  assert.equal(runtime.calls[0][0], "/api/media/upload");
  assert.equal(runtime.calls[0][1].method, "POST");
  assert.equal(audio.path, "media-opaque");
  assert.equal(JSON.stringify(audio).includes("/data/"), false);
});

test("YouTube imports expose renderer-compatible opaque source and cover references", async () => {
  const runtime = bridgeEnvironment({
    fetch: async (url, init) => {
      runtime.calls.push([url, init]);
      return response({
        audio: {
          id: "media-opaque",
          name: "song.mp3",
          url: "/api/media/media-opaque",
          cover: { id: "cover-opaque", url: "/api/media/cover-opaque" }
        }
      });
    }
  });
  const audio = await runtime.bridge.downloadYoutubeAudio("https://www.youtube.com/watch?v=abc");
  assert.deepEqual(JSON.parse(runtime.calls[0][1].body), { url: "https://www.youtube.com/watch?v=abc" });
  assert.equal(audio.path, "media-opaque");
  assert.equal(audio.cover.path, "cover-opaque");
  assert.equal(audio.coverUrl, "/api/media/cover-opaque");
});

test("chooseAudio surfaces upload failures from the stable API error", async () => {
  const runtime = bridgeEnvironment({
    fetch: async () => response({ error: { code: "FILE_TOO_LARGE", message: "Uploaded file is too large." } }, { ok: false, status: 413 })
  });
  const choosing = runtime.bridge.chooseAudio();
  const picker = runtime.created.find((element) => element.tagName === "INPUT");
  picker.files = [{ name: "song.wav" }];
  picker.dispatch("change");
  await assert.rejects(choosing, /Uploaded file is too large/);
});

test("exports download in the browser and revoke the temporary URL", async () => {
  const runtime = bridgeEnvironment({
    fetch: async (url, init) => {
      runtime.calls.push([url, init]);
      if (url === "/api/exports/chart") return response({ downloadUrl: "/api/media/chart-id", filename: "song.txt", format: "txt" });
      return response({ bytes: "chart" });
    }
  });
  const result = await runtime.bridge.exportChart({ title: "Song", bars: [] }, "txt");
  assert.deepEqual(plain(result), { path: "chart-id", format: "txt" });
  assert.equal(runtime.anchors[0].download, "song.txt");
  assert.equal(runtime.anchors[0].clicked, true);
  assert.equal(runtime.window.revoked, "blob:download");
});

test("exports still remove the anchor and revoke the blob URL when the browser click fails", async () => {
  const runtime = bridgeEnvironment({
    onCreate(element, tagName) {
      if (tagName === "a") element.clickError = new Error("download blocked");
    },
    fetch: async (url) => {
      if (url === "/api/exports/chart") return response({ downloadUrl: "/api/media/chart-id", filename: "song.txt", format: "txt" });
      return response({ bytes: "chart" });
    }
  });
  await assert.rejects(runtime.bridge.exportChart({ title: "Song", bars: [] }, "txt"), /download blocked/);
  assert.equal(runtime.anchors[0].removed, true);
  assert.equal(runtime.window.revoked, "blob:download");
});

test("audio export accepts the renderer's opaque path source", async () => {
  const runtime = bridgeEnvironment({
    fetch: async (url, init) => {
      runtime.calls.push([url, init]);
      if (url === "/api/exports/audio") return response({ downloadUrl: "/api/media/export-id", filename: "mix.wav", format: "wav" });
      return response({ bytes: "audio" });
    }
  });
  const result = await runtime.bridge.exportAudioTrack({ path: "source-id", label: "Full Mix" });
  assert.equal(JSON.parse(runtime.calls[0][1].body).mediaId, "source-id");
  assert.deepEqual(plain(result), { path: "export-id", format: "wav" });
});

test("saveSession persists before downloading and keeps the renderer path opaque", async () => {
  const runtime = bridgeEnvironment({
    fetch: async (url, init) => {
      runtime.calls.push([url, init]);
      if (url === "/api/sessions") return response({ id: "session-id", path: "session-id", session: { app: "ChordPilot" }, downloadUrl: "/api/sessions/session-id/download" });
      return response({ bytes: "session" });
    }
  });
  const result = await runtime.bridge.saveSession({ app: "ChordPilot", version: 1 });
  assert.equal(runtime.calls[0][0], "/api/sessions");
  assert.equal(runtime.calls[1][0], "/api/sessions/session-id/download");
  assert.deepEqual(plain(result), { path: "session-id" });
});

test("large web sessions use the existing disk upload before downloading", async () => {
  const runtime = bridgeEnvironment({
    fetch: async (url, init) => {
      runtime.calls.push([url, init]);
      if (url === "/api/sessions/import") return response({ id: "large-id", downloadUrl: "/api/sessions/large-id/download" });
      if (url === "/api/sessions/large-id/download") return response({ bytes: "session" });
      return response({ error: { code: "PAYLOAD_TOO_LARGE", message: "Request body is too large." } }, { ok: false, status: 413 });
    }
  });
  // UTF-8 bytes, not JS string length, determine which route fits.
  const session = { app: "ChordPilot", version: 1, chart: { notes: "音".repeat(4 * 1024 * 1024) } };
  assert.deepEqual(plain(await runtime.bridge.saveSession(session)), { path: "large-id" });
  assert.deepEqual(runtime.calls.map(([url]) => url), ["/api/sessions/import", "/api/sessions/large-id/download"]);
  const [[field, file]] = runtime.calls[0][1].body.entries;
  assert.equal(field, "session");
  assert.equal(file.type, "application/json");
  assert.equal(await file.text(), JSON.stringify(session));
});

test("openSession selects a stored session and imports an uploaded session", async () => {
  let choice;
  const runtime = bridgeEnvironment({
    window: {
      chordPilotSessionDialog: { choose: async (options) => choice(options) }
    },
    fetch: async (url) => {
      if (url === "/api/sessions") return response({ sessions: [{ id: "stored-id", title: "Stored" }] });
      if (url === "/api/sessions/stored-id") return response({ id: "stored-id", path: "stored-id", session: { app: "ChordPilot" } });
      return response({ id: "imported-id", path: "imported-id", session: { app: "ChordPilot" } });
    }
  });
  choice = async ({ sessions }) => sessions[0].id;
  assert.equal((await runtime.bridge.openSession()).path, "stored-id");
  choice = async ({ onImport }) => onImport({ name: "session.json" });
  assert.equal((await runtime.bridge.openSession()).path, "imported-id");
});

test("showMessage falls back to the browser alert dialog", async () => {
  const { bridge, window } = bridgeEnvironment();
  const result = await bridge.showMessage({ title: "Problem", message: "Something happened", detail: "Details" });
  assert.match(window.alerts[0], /Problem/);
  assert.match(window.alerts[0], /Something happened/);
  assert.deepEqual(plain(result), { response: 0, checkboxChecked: false });
});

test("onBackendLog shares one source until the final listener unsubscribes", () => {
  const delivered = [];
  const { bridge, eventSource } = bridgeEnvironment();
  const unsubscribeFirst = bridge.onBackendLog((message) => delivered.push(["first", message]));
  const unsubscribeSecond = bridge.onBackendLog((message) => delivered.push(["second", message]));
  eventSource.listener.callback({ data: JSON.stringify("working") });
  assert.deepEqual(delivered, [["first", "working"], ["second", "working"]]);
  unsubscribeFirst();
  assert.equal(eventSource.closed, false);
  unsubscribeSecond();
  assert.equal(eventSource.closed, true);
});

test("session dialog renders stored sessions, imports a file, and restores focus", async () => {
  const elements = {};
  for (const id of ["webSessionDialog", "webSessionList", "webSessionEmpty", "webSessionImportButton", "webSessionImport", "webSessionCancel"]) {
    elements[id] = makeElement(id === "webSessionDialog" ? "dialog" : id === "webSessionImport" ? "input" : "div");
  }
  elements.webSessionDialog.showModal = function showModal() { this.open = true; };
  elements.webSessionDialog.close = function close() { this.open = false; this.dispatch("close"); };
  const previous = makeElement("button");
  const document = {
    activeElement: previous,
    getElementById(id) { return elements[id]; },
    createElement: makeElement
  };
  const window = { document, chordPilot: undefined };
  loadScript("src/renderer/web-session-dialog.js", [], { window, document });
  const choosing = window.chordPilotSessionDialog.choose({
    sessions: [{ id: "stored-id", title: "Saved Song", audioName: "song.wav", savedAt: "2026-01-01T00:00:00.000Z" }],
    onImport: async (file) => ({ id: "imported-id", file })
  });
  assert.equal(elements.webSessionList.children.length, 1);
  elements.webSessionList.children[0].children[0].click();
  assert.equal(await choosing, "stored-id");
  assert.equal(previous.focused, true);
});

test("session dialog uploads the selected import and resolves its result", async () => {
  const elements = {};
  for (const id of ["webSessionDialog", "webSessionList", "webSessionEmpty", "webSessionImportButton", "webSessionImport", "webSessionCancel"]) {
    elements[id] = makeElement(id === "webSessionDialog" ? "dialog" : id === "webSessionImport" ? "input" : "button");
  }
  elements.webSessionDialog.showModal = function showModal() { this.open = true; };
  elements.webSessionDialog.close = function close() { this.open = false; this.dispatch("close"); };
  const document = {
    activeElement: makeElement("button"),
    getElementById(id) { return elements[id]; },
    createElement: makeElement
  };
  const window = { document };
  loadScript("src/renderer/web-session-dialog.js", [], { window, document });
  const file = { name: "portable.chordpilot-session.json" };
  const choosing = window.chordPilotSessionDialog.choose({
    sessions: [],
    onImport: async (selected) => ({ id: "imported-id", selected })
  });
  elements.webSessionImportButton.click();
  assert.equal(elements.webSessionImport.clicked, true);
  elements.webSessionImport.files = [file];
  elements.webSessionImport.dispatch("change");
  assert.deepEqual(plain(await choosing), { id: "imported-id", selected: file });
});

test("session dialog rejects an import error so the renderer can show the API message", async () => {
  const elements = {};
  for (const id of ["webSessionDialog", "webSessionList", "webSessionEmpty", "webSessionImportButton", "webSessionImport", "webSessionCancel"]) {
    elements[id] = makeElement(id === "webSessionDialog" ? "dialog" : id === "webSessionImport" ? "input" : "button");
  }
  elements.webSessionDialog.showModal = function showModal() { this.open = true; };
  elements.webSessionDialog.close = function close() { this.open = false; this.dispatch("close"); };
  const document = {
    activeElement: makeElement("button"),
    getElementById(id) { return elements[id]; },
    createElement: makeElement
  };
  const window = { document };
  loadScript("src/renderer/web-session-dialog.js", [], { window, document });
  const choosing = window.chordPilotSessionDialog.choose({
    sessions: [],
    onImport: async () => { throw new Error("Session data is invalid."); }
  });
  elements.webSessionImport.files = [{ name: "broken.json" }];
  elements.webSessionImport.dispatch("change");
  await assert.rejects(choosing, /Session data is invalid/);
  assert.equal(elements.webSessionDialog.open, false);
});

test("session dialog removes stale import handlers after a stored session is chosen", async () => {
  const elements = {};
  for (const id of ["webSessionDialog", "webSessionList", "webSessionEmpty", "webSessionImportButton", "webSessionImport", "webSessionCancel"]) {
    elements[id] = makeElement(id === "webSessionDialog" ? "dialog" : id === "webSessionImport" ? "input" : "button");
  }
  elements.webSessionDialog.showModal = function showModal() { this.open = true; };
  elements.webSessionDialog.close = function close() { this.open = false; this.dispatch("close"); };
  const document = {
    activeElement: makeElement("button"),
    getElementById(id) { return elements[id]; },
    createElement: makeElement
  };
  const window = { document };
  loadScript("src/renderer/web-session-dialog.js", [], { window, document });

  let staleImports = 0;
  const first = window.chordPilotSessionDialog.choose({
    sessions: [{ id: "stored-id", title: "Stored" }],
    onImport: async () => { staleImports += 1; }
  });
  elements.webSessionList.children[0].children[0].click();
  assert.equal(await first, "stored-id");

  let currentImports = 0;
  const second = window.chordPilotSessionDialog.choose({
    sessions: [],
    onImport: async () => { currentImports += 1; return { id: "imported-id" }; }
  });
  elements.webSessionImport.files = [{ name: "portable.json" }];
  elements.webSessionImport.dispatch("change");
  assert.deepEqual(plain(await second), { id: "imported-id" });
  assert.equal(staleImports, 0);
  assert.equal(currentImports, 1);
});

test("session dialog manages sessions and cache with confirmations and refreshed public usage", async () => {
  const elements = {};
  const ids = [
    "webSessionDialog", "webSessionList", "webSessionEmpty", "webSessionImportButton", "webSessionImport", "webSessionCancel",
    "webStorageSummary", "webStorageError", "webClearAnalysis", "webClearModels", "webClearAll"
  ];
  for (const id of ids) elements[id] = makeElement(id === "webSessionDialog" ? "dialog" : "button");
  elements.webSessionDialog.showModal = function showModal() { this.open = true; };
  elements.webSessionDialog.close = function close() { this.open = false; this.dispatch("close"); };
  const document = {
    activeElement: makeElement("button"),
    getElementById(id) { return elements[id]; },
    createElement: makeElement
  };
  const confirmations = [];
  const window = {
    document,
    confirm(message) { confirmations.push(message); return true; }
  };
  loadScript("src/renderer/web-session-dialog.js", [], { window, document });
  const calls = [];
  const choosing = window.chordPilotSessionDialog.choose({
    sessions: [{ id: "stored-id", title: "Saved Song", audioName: "song.wav" }],
    storage: {
      media: { count: 1, bytes: 1024 }, generated: { count: 2, bytes: 2048 }, sessions: { count: 1, bytes: 512 },
      analysis: { count: 3, bytes: 4096 }, models: { count: 1, bytes: 8192 }
    },
    queue: { active: 0, queued: 0, closing: false },
    onDelete: async (id) => {
      calls.push(["delete", id]);
      return { sessions: [], storage: { media: { count: 1, bytes: 1024 }, generated: { count: 2, bytes: 2048 }, sessions: { count: 0, bytes: 0 }, analysis: { count: 3, bytes: 4096 }, models: { count: 1, bytes: 8192 } }, queue: { active: 0, queued: 0, closing: false } };
    },
    onClearCache: async (scope) => {
      calls.push(["clear", scope]);
      return { sessions: [], storage: { media: { count: 1, bytes: 1024 }, generated: { count: 2, bytes: 2048 }, sessions: { count: 0, bytes: 0 }, analysis: { count: 0, bytes: 0 }, models: { count: 1, bytes: 8192 } }, queue: { active: 0, queued: 0, closing: false } };
    }
  });

  assert.match(elements.webStorageSummary.textContent, /Uploads 1 · 1 KB/);
  assert.match(elements.webStorageSummary.textContent, /Generated 2 · 2 KB/);
  const deleteButton = elements.webSessionList.children[0].children[1];
  deleteButton.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls[0], ["delete", "stored-id"]);
  assert.equal(elements.webSessionList.children.length, 0);
  assert.equal(elements.webSessionEmpty.hidden, false);

  elements.webClearAnalysis.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls[1], ["clear", "analysis"]);
  assert.match(elements.webStorageSummary.textContent, /Analysis cache 0 · 0 B/);
  assert.equal(confirmations.length, 2);
  elements.webSessionCancel.click();
  assert.equal(await choosing, null);
});

test("session dialog disables cache actions while busy and never exposes mutation error details", async () => {
  const elements = {};
  const ids = [
    "webSessionDialog", "webSessionList", "webSessionEmpty", "webSessionImportButton", "webSessionImport", "webSessionCancel",
    "webStorageSummary", "webStorageError", "webClearAnalysis", "webClearModels", "webClearAll"
  ];
  for (const id of ids) elements[id] = makeElement(id === "webSessionDialog" ? "dialog" : "button");
  elements.webSessionDialog.showModal = function showModal() { this.open = true; };
  elements.webSessionDialog.close = function close() { this.open = false; this.dispatch("close"); };
  const document = { activeElement: makeElement("button"), getElementById(id) { return elements[id]; }, createElement: makeElement };
  const window = { document, confirm: () => true };
  loadScript("src/renderer/web-session-dialog.js", [], { window, document });
  const choosing = window.chordPilotSessionDialog.choose({
    sessions: [{ id: "stored-id", title: "Saved" }], storage: {}, queue: { active: 1, queued: 0, closing: false },
    onDelete: async () => { throw new Error("private /data/sessions/stored-id.json"); }
  });

  assert.equal(elements.webClearAnalysis.disabled, true);
  assert.equal(elements.webClearModels.disabled, true);
  assert.equal(elements.webClearAll.disabled, true);
  elements.webSessionList.children[0].children[1].click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(elements.webStorageError.hidden, false);
  assert.equal(elements.webStorageError.textContent, "Could not update server storage. Please try again.");
  assert.equal(elements.webStorageError.textContent.includes("/data/"), false);
  elements.webSessionCancel.click();
  await choosing;
});

test('melody bridge forwards only the canonical isolated lead choice (not a path)',async()=>{
  const runtime=bridgeEnvironment({fetch:async(url,init)=>{runtime.calls.push([url,init]);return response({result:{ok:true,events:[]}});}});
  await runtime.bridge.analyzeMelody({audioPath:'media-id',melodySource:'vocals_lead',sourcePaths:{vocals_lead:'private.wav'}});
  assert.deepEqual(JSON.parse(runtime.calls[0][1].body),{mediaId:'media-id',force:false,melodySource:'vocals_lead'});
  await runtime.bridge.analyzeMelody({audioPath:'media-id',melodySource:'private.wav'});
  assert.deepEqual(JSON.parse(runtime.calls[1][1].body),{mediaId:'media-id',force:false});
});

test("web preview keeps the structured missing-media error for the relink flow",async()=>{
  const {bridge}=bridgeEnvironment({fetch:async()=>response({error:{code:"MEDIA_NOT_FOUND",message:"Media not found."}},{ok:false,status:404})});
  await assert.rejects(bridge.processAudio({audioPath:"old-id",semitones:2,tempoRate:1}),e=>e.code==="MEDIA_NOT_FOUND"&&e.message==="Media not found.");
});

test("transcription bridge forwards expected opaque take IDs, not source paths", async () => {
  const runtime=bridgeEnvironment({fetch:async(url,init)=>{runtime.calls.push([url,init]);return response({result:{ok:true,events:[]}});}});
  await runtime.bridge.analyzeDrums({audioPath:"song",expectedStemIds:{drums:"take-a"},requestedTakeHashes:{drums:"a".repeat(64)},sourcePaths:{drums:"private.wav"}});
  await runtime.bridge.analyzeMelody({audioPath:"song",melodySource:"vocals_lead",expectedStemIds:{vocals:"v",vocals_lead:"l"},requestedTakeHashes:{vocals:"b".repeat(64)},sourcePaths:{vocals:"private.wav"}});
  assert.deepEqual(JSON.parse(runtime.calls[0][1].body),{mediaId:"song",force:false,expectedStemIds:{drums:"take-a"},requestedTakeHashes:{drums:"a".repeat(64)}});
  assert.deepEqual(JSON.parse(runtime.calls[1][1].body),{mediaId:"song",force:false,melodySource:"vocals_lead",expectedStemIds:{vocals:"v",vocals_lead:"l"},requestedTakeHashes:{vocals:"b".repeat(64)}});
});

test("large pretty native session imports by compacting whitespace without changing values", async () => {
  const session={app:"ChordPilot",version:1,chart:{bars:[{start:0,chord:"C/E",lyrics:"音 楽",notes:"a  b"}]},ui:{currentTime:12.5}};
  const file=new Blob([JSON.stringify(session)," ".repeat(33*1024*1024)],{type:"application/json"});
  let uploaded;
  const runtime=bridgeEnvironment({
    window:{chordPilotSessionDialog:{choose:opts=>opts.onImport(file)}},
    fetch:async(url,init)=>{
      if(url==="/api/sessions/import"){
        uploaded=init.body.entries[0][1];
        if(uploaded.size>=32*1024*1024)return response({error:{code:"INVALID_SESSION_UPLOAD",message:"too large"}},{ok:false,status:413});
        return response({id:"imported-id",session:JSON.parse(await uploaded.text())});
      }
      return response({sessions:[]});
    }
  });
  const loaded=await runtime.bridge.openSession();
  assert.deepEqual(plain(loaded.session),session);
  assert.equal(uploaded.size,new Blob([JSON.stringify(session)]).size);
  assert.ok(file.size>32*1024*1024);
});

test("oversized native import still enforces compact size and rejects malformed data", async () => {
  const malformed = new Blob(["{"," ".repeat(32*1024*1024)]);
  const nonSession = new Blob([JSON.stringify({not:"ChordPilot"})," ".repeat(33*1024*1024)]);
  let uploaded=0;
  for (const [file,pattern] of [[malformed,/invalid/],[nonSession,/invalid/],[{size:129*1024*1024,text:()=>{throw Error("must not read")}},/too large to import/]]) {
    const runtime=bridgeEnvironment({
      window:{chordPilotSessionDialog:{choose:opts=>opts.onImport(file)}},
      fetch:async url=>{if(url==="/api/sessions/import")uploaded++;return response({sessions:[]});}
    });
    await assert.rejects(runtime.bridge.openSession(),pattern);
  }
  assert.equal(uploaded,0);
});

test("large compact desktop sessions reach the new bounded server instead of the old 32 MiB client cap", async () => {
  const session={app:"ChordPilot",version:1,chart:{title:"Large full analysis",notes:"x".repeat(34*1024*1024)}};
  const file=new Blob([JSON.stringify(session)],{type:"application/json"});
  let uploaded;
  const runtime=bridgeEnvironment({window:{chordPilotSessionDialog:{choose:opts=>opts.onImport(file)}},
    fetch:async(url,init)=>{if(url==="/api/sessions/import"){uploaded=init.body.entries[0][1];return response({id:"big",session:JSON.parse(await uploaded.text())});}return response({sessions:[]});}});
  const opened=await runtime.bridge.openSession();
  assert.equal(opened.session.chart.notes.length,session.chart.notes.length);
  assert.ok(uploaded.size>32*1024*1024);
});

test("large charts use a bounded disk upload without dropping evidence or changing export format", async () => {
  const chart={title:"Big chart",bars:[{chord:"F#m7",evidence:{source:"other/accompaniment stem"}}],debug:"x".repeat(11*1024*1024)};
  const runtime=bridgeEnvironment({fetch:async(url,init)=>{runtime.calls.push([url,init]);return url==="/api/exports/chart"?response({downloadUrl:"/api/media/chart",filename:"big.json",format:"json"}):response({bytes:"chart"});}});
  await runtime.bridge.exportChart(chart,"json");
  assert.ok(runtime.calls[0][1].body.entries,"Expected a multipart upload, not a huge JSON request");
  const file=runtime.calls[0][1].body.entries[0][1],payload=JSON.parse(await file.text());
  assert.equal(payload.format,"json");assert.equal(payload.chart.debug.length,chart.debug.length);assert.equal(payload.chart.bars[0].evidence.source,"other/accompaniment stem");
});

test("web session downloads use the stored server-provided title-based filename", async () => {
  const runtime=bridgeEnvironment({fetch:async url=>url==="/api/sessions"?response({id:"id",filename:"我是愤怒 2.0.chordpilot-session.json",downloadUrl:"/api/sessions/id/download"}):response({bytes:"session"})});
  await runtime.bridge.saveSession({app:"ChordPilot",version:1,chart:{title:"我是愤怒 2.0"}});
  assert.equal(runtime.anchors[0].download,"我是愤怒 2.0.chordpilot-session.json");
});

test("saved-stem relink bridge sends only opaque session and chosen media IDs",async()=>{
 const runtime=bridgeEnvironment();
 await runtime.bridge.relinkSavedStems("session-id","new-recording-id");
 assert.equal(runtime.calls[0][0],"/api/sessions/session-id/relink-stems");
 assert.deepEqual(JSON.parse(runtime.calls[0][1].body),{mediaId:"new-recording-id"});
});

test('cancelling a running session import aborts its upload and disables duplicate imports',async()=>{
 const elements={};
 for(const id of ["webSessionDialog","webSessionList","webSessionEmpty","webSessionImportButton","webSessionImport","webSessionCancel"])elements[id]=makeElement(id==="webSessionDialog"?"dialog":"button");
 elements.webSessionDialog.showModal=function(){this.open=true;};elements.webSessionDialog.close=function(){this.open=false;this.dispatch("close");};
 const document={activeElement:makeElement("button"),getElementById:id=>elements[id],createElement:makeElement};
 const window={document};loadScript("src/renderer/web-session-dialog.js",[],{window,document,AbortController});
 let calls=0,signal,finish;
 const run=window.chordPilotSessionDialog.choose({onImport:(_,opts)=>{calls++;signal=opts?.signal;return new Promise(resolve=>finish=resolve);}});
 elements.webSessionImport.files=[{name:'original.json'}];elements.webSessionImport.dispatch("change");
 assert.equal(calls,1);assert.equal(elements.webSessionImportButton.disabled,true);
 elements.webSessionImport.dispatch("change");assert.equal(calls,1);
 elements.webSessionCancel.click();assert.equal(await run,null);assert.equal(signal.aborted,true);
 finish({id:'late'});await Promise.resolve();
 assert.equal(elements.webSessionDialog.open,false);
});
test('superseding an open session dialog resolves the old chooser instead of sharing its listeners',async()=>{
 const elements={};
 for(const id of ["webSessionDialog","webSessionList","webSessionEmpty","webSessionImportButton","webSessionImport","webSessionCancel"])elements[id]=makeElement(id==="webSessionDialog"?"dialog":"button");
 elements.webSessionDialog.showModal=function(){this.open=true;};elements.webSessionDialog.close=function(){this.open=false;this.dispatch("close");};
 const document={activeElement:makeElement("button"),getElementById:id=>elements[id],createElement:makeElement};
 const window={document};loadScript("src/renderer/web-session-dialog.js",[],{window,document,AbortController});
 let old=0,latest=0;
 const first=window.chordPilotSessionDialog.choose({onImport:async()=>{old++;return {id:'old'};}});
 const second=window.chordPilotSessionDialog.choose({onImport:async()=>{latest++;return {id:'new'};}});
 elements.webSessionImport.files=[{name:'new.json'}];elements.webSessionImport.dispatch("change");
 assert.equal(await first,null);assert.equal((await second).id,'new');assert.equal(old,0);assert.equal(latest,1);
});
test('queued close from a superseded HTML dialog cannot settle the replacement chooser',async()=>{
 const elements={};
 for(const id of ["webSessionDialog","webSessionList","webSessionEmpty","webSessionImportButton","webSessionImport","webSessionCancel"])elements[id]=makeElement(id==="webSessionDialog"?"dialog":"button");
 elements.webSessionDialog.showModal=function(){this.open=true;};elements.webSessionDialog.close=function(){this.open=false;};
 const document={activeElement:makeElement("button"),getElementById:id=>elements[id],createElement:makeElement};
 const window={document};loadScript("src/renderer/web-session-dialog.js",[],{window,document,AbortController});
 const first=window.chordPilotSessionDialog.choose({});
 const second=window.chordPilotSessionDialog.choose({sessions:[{id:'valid',title:'Valid'}]});
 elements.webSessionDialog.dispatch("close"); // queued event from previous dialog; current dialog is open
 elements.webSessionList.children[0].children[0].click();elements.webSessionDialog.dispatch("close");
 assert.equal(await first,null);assert.equal(await second,'valid');
});

test("browser source verification requests no saved-stem attachment when the chart has none",async()=>{
 const runtime=bridgeEnvironment();
 await runtime.bridge.relinkSavedStems("session-id","new-recording-id",{verifyOnly:true});
 assert.deepEqual(JSON.parse(runtime.calls[0][1].body),{mediaId:"new-recording-id",verifyOnly:true});
});

test("Passage Lab bridge forwards the recording fingerprint as a mismatch veto",async()=>{
 const runtime=bridgeEnvironment();
 await runtime.bridge.analyzeRange({audioPath:"source-id",sources:["full_mix"],start:0,end:.5,expectedSourceHash:"a".repeat(64)});
 assert.equal(JSON.parse(runtime.calls[0][1].body).expectedSourceHash,"a".repeat(64));
});

test("browser preview forwards the original fingerprint",async()=>{
 const runtime=bridgeEnvironment();
 await runtime.bridge.processAudio({audioPath:"source-id",expectedSourceHash:"a".repeat(64)});
 assert.equal(JSON.parse(runtime.calls[0][1].body).expectedSourceHash,"a".repeat(64));
});

test("all source-dependent browser operations forward an expected fingerprint",async()=>{
 const runtime=bridgeEnvironment(),hash="a".repeat(64),p={audioPath:"source-id",expectedSourceHash:hash};
 await runtime.bridge.analyze(p.audioPath,"fast",{},hash);
 await runtime.bridge.prepareStems(p.audioPath,{},hash);
 await runtime.bridge.analyzeStructure({...p,grid:{duration:2,bars:[]}});
 await runtime.bridge.analyzeDrums(p);
 await runtime.bridge.analyzeMelody(p);
 assert.deepEqual(runtime.calls.map(([,request])=>JSON.parse(request.body).expectedSourceHash),Array(5).fill(hash));
});

test("browser playback URL pins displayed source, stem and preview receipts without replacing opaque IDs",async()=>{
 const hash="a".repeat(64), other="b".repeat(64);
 const runtime=bridgeEnvironment({fetch:async()=>response({session:{audio:{id:"source-id",url:"/api/media/source-id",content_sha256:hash},chart:{stems:{ok:true,stems:[{name:"drums",id:"drum-id",url:"/api/media/drum-id",content_sha256:other},{name:"bass",id:"legacy",url:"/api/media/legacy"}]}},audioPreview:{id:"preview-id",url:"/api/media/preview-id",content_sha256:hash}}})});
 const result=await runtime.bridge.openSessionPath("session-id"),s=result.session;
 assert.equal(s.audio.path,"source-id");assert.equal(s.audio.url,"/api/media/source-id?sha256="+hash);
 assert.equal(s.chart.stems.stems[0].path,"drum-id");assert.equal(s.chart.stems.stems[0].url,"/api/media/drum-id?sha256="+other);
 assert.equal(s.chart.stems.stems[1].url,"/api/media/legacy");
 assert.equal(s.audioPreview.url,"/api/media/preview-id?sha256="+hash);
});

for(const action of ["chart","audio"])for(const stage of ["receipt","blob"])test(`web ${action} export does not download when current project expires during ${stage}; retry works`,async()=>{
 let valid=true,finish,first=true;
 const env=bridgeEnvironment({fetch:async(url)=>{
   if(url.includes('/api/exports/')){
     const result=response({downloadUrl:'/api/media/export-id',filename:'export.bin',format:'wav'});
     if(first&&stage==='receipt')return new Promise(resolve=>{finish=()=>resolve(result)});
     return result;
   }
   const result=response({data:'export'});
   if(first&&stage==='blob')result.blob=()=>new Promise(resolve=>{finish=()=>resolve({data:'export'})});
   return result;
 }});
 const run=()=>action==='chart'?env.bridge.exportChart({title:'Song',bars:[]},'txt',()=>valid)
  :env.bridge.exportAudioTrack({path:'stem-id'},()=>valid);
 const old=run();while(!finish)await new Promise(r=>setImmediate(r));valid=false;finish();
 assert.equal(await old,null);assert.equal(env.anchors.length,0);
 first=false;valid=true;assert.ok(await run());assert.equal(env.anchors.length,1);assert.ok(env.anchors[0].clicked);
});

test("Passage Lab forwards only the optional local abort signal into fetch",async()=>{
 const controller=new AbortController();
 let received;const runtime=bridgeEnvironment({fetch:async(url,init)=>{received=init;return response({result:{ok:true}});}});
 await runtime.bridge.analyzeRange({audioPath:'source-id',sources:['bass'],start:0,end:1},{signal:controller.signal});
 assert.equal(received.signal,controller.signal);assert.equal(JSON.parse(received.body).signal,undefined);
});

test("all renderer analysis routes forward local abort signals, never in posted JSON",async()=>{
 const controller=new AbortController(),options={signal:controller.signal};const observed=[];
 const runtime=bridgeEnvironment({fetch:async(url,init)=>{observed.push(init);return response({chart:{bars:[]},stems:{},result:{}});}});
 const bridge=runtime.bridge;
 await bridge.analyze("source","fast",{},undefined,options);
 await bridge.prepareStems("source",{},undefined,options);
 await bridge.analyzeDrums({audioPath:"source"},options);
 await bridge.analyzeMelody({audioPath:"source"},options);
 await bridge.analyzeStructure({audioPath:"source",grid:{}},options);
 assert.equal(observed.length,5);assert.ok(observed.every(x=>x.signal===controller.signal&&!JSON.parse(x.body).signal));
});

test("session upload commit is retained even if browser download fails; exact download retry does not save again",async()=>{
 let saves=0,downloads=0;
 const runtime=bridgeEnvironment({fetch:async url=>{
  if(url==="/api/sessions"){saves++;return response({id:"retained-id",downloadUrl:"/api/sessions/retained-id/download",filename:"Stored.json"});}
  downloads++;
  if(downloads===1)return response({error:{message:"download blocked"}},{ok:false,status:503});
  const result=response({session:true});result.headers={get:()=> 'attachment; filename="Stored.json"'};return result;
 }});
 const saved=await runtime.bridge.saveSession({app:"ChordPilot",version:1});
 assert.equal(saved.path,"retained-id");assert.match(saved.downloadError,/download blocked/);
 await runtime.bridge.downloadSavedSession(saved.path);
 assert.equal(saves,1);assert.equal(downloads,2);assert.equal(runtime.anchors[0].download,"Stored.json");
});

test("saved-session Download button keeps chooser open and cancellation invalidates its late callback",async()=>{
 const elements={};
 for(const id of ["webSessionDialog","webSessionList","webSessionEmpty","webSessionImportButton","webSessionImport","webSessionCancel"])elements[id]=makeElement(id==="webSessionDialog"?"dialog":"button");
 elements.webSessionDialog.showModal=function(){this.open=true;};elements.webSessionDialog.close=function(){this.open=false;this.dispatch("close");};
 const document={activeElement:makeElement("button"),getElementById:id=>elements[id],createElement:makeElement};
 const window={document};loadScript("src/renderer/web-session-dialog.js",[],{window,document});
 let done,captured,downloads=0;
 const choose=window.chordPilotSessionDialog.choose({sessions:[{id:"saved",title:"Saved"}],onDownload:(id,current)=>new Promise(resolve=>{captured=id;done=()=>{if(current())downloads++;resolve();};})});
 elements.webSessionList.children[0].children[1].click();assert.equal(captured,"saved");assert.ok(elements.webSessionDialog.open);
 elements.webSessionCancel.click();assert.equal(await choose,null);done();await new Promise(r=>setImmediate(r));assert.equal(downloads,0);
});

test("MusicXML export forwards the explicit score mode without changing other formats",async()=>{
  const payloads=[];
  const runtime=bridgeEnvironment({fetch:async(url,opts)=>{
    if(url==="/api/exports/chart"){
      payloads.push(JSON.parse(opts.body));
      return response({downloadUrl:"/api/media/chart-id",filename:"score.musicxml",format:"musicxml"});
    }
    return response({bytes:"score"});
  }});
  await runtime.bridge.exportChart({title:"Score",bars:[]},"musicxml",()=>true,"full-score");
  assert.equal(payloads[0].musicxmlMode,"full-score");
  await runtime.bridge.exportChart({title:"Score",bars:[]},"txt");
  assert.equal(payloads[1].musicxmlMode,undefined);
});

test("web bridge engine flags are read-only and discard paths and malformed responses",async()=>{
 const flags={'sheetsage2-refined':false,chordformer:true,chordmini:false,dettato:true,'moss-music-8b':false};
 let count=0;
 const runtime=bridgeEnvironment({fetch:async(url,init)=>{
  assert.equal(url,'/api/engine-availability');assert.equal(init.cache,'no-store');assert.equal(init.method,undefined);
  return response(count++===0?{ok:true,engines:{...flags,runner_path:'/private/file'}}:{ok:true,engines:{...flags,dettato:'/private/path'}});
 }});
 assert.deepEqual(plain(await runtime.bridge.engineAvailability()),{ok:true,engines:flags});
 await assert.rejects(()=>runtime.bridge.engineAvailability(),error=>/configuration/.test(error.message)&&!error.message.includes('/private'));
});
