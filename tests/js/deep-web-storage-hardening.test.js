const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const { createWebApp } = require("../../src/web/app");
const { assertContained, createStorage } = require("../../src/web/storage");
const { createLogBroker, createSerialQueue } = require("../../src/web/work-queue");

async function startServer(t, services = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-deep-web-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storage = createStorage({ root });
  storage.initialize();
  const app = createWebApp({
    rendererRoot: path.resolve(__dirname, "../../src/renderer"),
    storage,
    services: {
      async buildAudioPayload() { return {}; },
      async analyze() { return { title: "Song", bars: [] }; },
      async exportChart({ outputPath }) { fs.writeFileSync(outputPath, "C | G\n", "utf8"); return { path: outputPath }; },
      ...services
    },
    queue: createSerialQueue(),
    logBroker: createLogBroker(),
    uploadLimitBytes: 1024 * 1024
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  return { root, storage, baseUrl: `http://127.0.0.1:${port}` };
}

test("web server rejects malformed multipart uploads, invalid analyze mode/options, and bad source hashes cleanly", async (t) => {
  let analyzeCalls = 0;
  const runtime = await startServer(t, {
    async analyze() { analyzeCalls += 1; return { title: "Song", bars: [] }; }
  });

  // Malformed multipart boundary must return 400 JSON, not 500
  const badUpload = await fetch(`${runtime.baseUrl}/api/media/upload`, {
    method: "POST",
    headers: { "Content-Type": "multipart/form-data; boundary=---broken" },
    body: "not-a-valid-multipart-payload"
  });
  assert.equal(badUpload.status, 400);
  assert.match(badUpload.headers.get("content-type") || "", /application\/json/i);

  // Register a real media file
  const wavPath = path.join(runtime.root, "tone.wav");
  fs.writeFileSync(wavPath, Buffer.alloc(64, 1));
  const media = await runtime.storage.registerExisting({ sourcePath: wavPath, originalName: "tone.wav", kind: "source", copy: true });

  // Invalid mode or non-object options on /api/analyze must return 400 before queueing
  const badMode = await fetch(`${runtime.baseUrl}/api/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mediaId: media.id, mode: "turbo" })
  });
  assert.equal(badMode.status, 400);
  const badOptions = await fetch(`${runtime.baseUrl}/api/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mediaId: media.id, options: ["not", "an", "object"] })
  });
  assert.equal(badOptions.status, 400);

  // Malformed expectedSourceHash on /api/analyze must return 400 INVALID_MEDIA_FINGERPRINT
  const badHash = await fetch(`${runtime.baseUrl}/api/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mediaId: media.id, expectedSourceHash: "not-a-sha256" })
  });
  assert.equal(badHash.status, 400);
  const badHashBody = await badHash.json();
  assert.equal(badHashBody.error?.code, "INVALID_MEDIA_FINGERPRINT");
  assert.equal(analyzeCalls, 0);

  // HEAD /api/events must close immediately instead of hanging as an SSE stream
  const headEvents = await fetch(`${runtime.baseUrl}/api/events`, { method: "HEAD" });
  assert.equal(headEvents.status, 200);
});

test("web server error middleware resets Content-Type/Content-Disposition and handles non-string media IDs and surrogate titles", async (t) => {
  const runtime = await startServer(t);
  const wavPath = path.join(runtime.root, "ok.wav");
  fs.writeFileSync(wavPath, Buffer.alloc(64, 2));
  const media = await runtime.storage.registerExisting({ sourcePath: wavPath, originalName: "C:\\fakepath\\song.wav", kind: "source", copy: true });
  assert.equal(media.name, "song.wav");

  // Delete underlying file after registration so GET /api/media/:id fails cleanly as JSON without stale headers
  fs.unlinkSync(media.path);
  const missingResp = await fetch(`${runtime.baseUrl}/api/media/${media.id}`);
  assert.equal(missingResp.status, 404);
  assert.match(missingResp.headers.get("content-type") || "", /application\/json/i);
  assert.equal(missingResp.headers.get("content-disposition"), null);

  // Non-string mediaId in POST /api/analyze must return 400 INVALID_MEDIA_ID, not 500 TypeError
  const nonStringId = await fetch(`${runtime.baseUrl}/api/analyze`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mediaId: 12345 })
  });
  assert.equal(nonStringId.status, 400);

  // Non-string format in /api/exports/chart must return 400, not 500 TypeError
  const badFormatResp = await fetch(`${runtime.baseUrl}/api/exports/chart`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ format: 123, chart: { title: "Song", bars: [] } })
  });
  assert.equal(badFormatResp.status, 400);

  // Session download with unpaired surrogate in title must not throw ERR_INVALID_CHAR on Content-Disposition
  const saved = await runtime.storage.saveSession({
    app: "ChordPilot",
    version: 1,
    audio: { name: "song.wav", id: media.id },
    chart: { title: "Bad\uD800Title", bars: [{ number: 1, start: 0, end: 2, chord: "C" }] }
  });
  const dlResp = await fetch(`${runtime.baseUrl}/api/sessions/${saved.id}/download`);
  assert.equal(dlResp.status, 200);
  assert.match(dlResp.headers.get("content-disposition") || "", /attachment;/i);
});

test("storage handles ..-prefixed directories, Windows path names, and corrupt null media metadata", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-deep-storage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storage = createStorage({ root });
  storage.initialize();

  // Dot-dot prefixed directory inside root must not be falsely rejected by assertContained
  const weirdDir = path.join(root, "..cache");
  assert.doesNotThrow(() => assertContained(root, weirdDir));
  fs.mkdirSync(weirdDir, { recursive: true });
  const weirdFile = path.join(weirdDir, "tone.wav");
  fs.writeFileSync(weirdFile, Buffer.alloc(32, 3));
  const registered = await storage.registerExisting({ sourcePath: weirdFile, originalName: "..", kind: "source", copy: true });
  assert.equal(registered.name, "media.wav");

  // Corrupt media metadata JSON ("null") must throw INVALID_MEDIA_METADATA instead of TypeError
  const metaPath = path.join(root, "media", `${registered.id}.json`);
  fs.writeFileSync(metaPath, "null", "utf8");
  assert.throws(() => storage.resolveMedia(registered.id), (err) => err?.code === "INVALID_MEDIA_METADATA");
});

test("web-session-dialog clears stale storage error message when reopened", async () => {
  const code = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/web-session-dialog.js"), "utf8");
  const makeEl = () => ({
    hidden: false,
    textContent: "",
    innerHTML: "",
    value: "",
    disabled: false,
    children: [],
    className: "",
    listeners: {},
    setAttribute() {},
    append() {},
    appendChild() {},
    focus() {},
    querySelectorAll() { return []; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    removeEventListener(type) { delete this.listeners[type]; },
    showModal() {},
    close() { this.listeners.close?.(); }
  });
  const elements = {
    webSessionDialog: makeEl(),
    webSessionList: makeEl(),
    webSessionEmpty: makeEl(),
    webSessionImportButton: makeEl(),
    webSessionImport: makeEl(),
    webSessionCancel: makeEl(),
    webStorageSummary: makeEl(),
    webStorageError: makeEl()
  };
  elements.webStorageError.hidden = false;
  elements.webStorageError.textContent = "Stale previous failure";

  const sandbox = {
    window: { confirm: () => true },
    document: {
      activeElement: null,
      getElementById: (id) => elements[id] || null,
      createElement: () => makeEl()
    },
    AbortController
  };
  vm.runInNewContext(code, sandbox);
  const promise = sandbox.window.chordPilotSessionDialog.choose({ sessions: [] });
  assert.equal(elements.webStorageError.hidden, true);
  assert.equal(elements.webStorageError.textContent, "");
  elements.webSessionCancel.listeners.click?.({ preventDefault() {} });
  assert.equal(await promise, null);
});
