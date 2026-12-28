const http = require("node:http");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { EventEmitter } = require("node:events");

const { createWebApp } = require("../../src/web/app");
const { createWebRuntime, parseWebEnvironment } = require("../../src/web/server");
const { createStorage } = require("../../src/web/storage");
const { createLogBroker, createSerialQueue } = require("../../src/web/work-queue");
const { createChordPilotServices } = require("../../src/runtime/chordpilot-services");

test('structure route resolves the registered full mix and never trusts a supplied source path',async t=>{
  const calls=[];const runtime=await startTestServer(t,{services:{async analyzeStructure(payload){calls.push(payload);return {version:1,analysis:{status:'estimated',segments:[{id:'a',start:0,end:2,group:'A',role:null}],source_path:payload.audioPath},manual_segments:null};}}});
  const song=await uploadFixture(runtime,'structure.wav',studyWav([220]));
  const response=await postJson(runtime,'/api/analyze-structure',{mediaId:song.id,audioPath:'attacker.wav',grid:{duration:2,bars:[{start:0}]}});
  assert.equal(response.status,200,JSON.stringify(response.body));assert.equal(calls.length,1);
  assert.notEqual(calls[0].audioPath,'attacker.wav');assert.ok(fs.existsSync(calls[0].audioPath));
  assert.equal(response.body.result.analysis.source_path,undefined);
  const invalid=await postJson(runtime,'/api/analyze-structure',{mediaId:'missing',audioPath:calls[0].audioPath,grid:{}});
  assert.notEqual(invalid.status,200);assert.equal(calls.length,1);
});

function studyWav(frequencies, seconds = 2) {
  const sr = 22050; const count = sr * seconds; const bytes = Buffer.alloc(44 + count * 2);
  bytes.write("RIFF", 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16); bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sr, 24); bytes.writeUInt32LE(sr * 2, 28); bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36); bytes.writeUInt32LE(count * 2, 40);
  for (let i = 0; i < count; i++) bytes.writeInt16LE(Math.round(frequencies.reduce((sum, hz) => sum + .15 * Math.sin(2 * Math.PI * hz * i / sr), 0) * 32767), 44 + i * 2);
  return bytes;
}

for(const kind of ['drums','melody'])test(`optional ${kind} routes use registered stem paths and persist results in sessions`, async t => {
  const source=kind==='melody'?'vocals':'drums';
  let runtime;const calls=[];
  runtime=await startTestServer(t,{services:{
    async prepareStems({audioPath}) {
      calls.push('stems');
      const stem=path.join(runtime.root,source+'.wav');fs.writeFileSync(stem,studyWav([80]));
      return {ok:true,stems:[{name:source,path:stem,status:'ready'}]};
    },
    async [kind==='melody'?'analyzeMelody':'analyzeDrums']({sourcePaths}) {
      calls.push(kind);assert.ok(fs.existsSync(sourcePaths[source]));assert.notEqual(sourcePaths[source],'attacker.wav');
      return {ok:true,events:kind==='melody'?[{start:.25,end:.75,midi:72}]:[{time:.25,instrument:'kick',score:.8}]};
    }
  }});
  const song=await uploadFixture(runtime,'drum-song.wav',studyWav([80]));
  const missing=await postJson(runtime,'/api/analyze-'+kind,{mediaId:song.id,sourcePaths:{[source]:'attacker.wav'}});
  assert.notEqual(missing.status,200);assert.deepEqual(calls,[]);
  const prepared=await postJson(runtime,'/api/prepare-stems',{mediaId:song.id});assert.equal(prepared.status,200);
  const analyzed=await postJson(runtime,'/api/analyze-'+kind,{mediaId:song.id,sourcePaths:{[source]:'attacker.wav'}});
  assert.equal(analyzed.status,200,JSON.stringify(analyzed.body));assert.deepEqual(calls,['stems',kind]);
  const stored=await runtime.storage.saveSession({app:'ChordPilot',version:1,audio:song,chart:{bars:[{start:0,chord:'C/E'}],[kind]:analyzed.body.result,stems:prepared.body.stems}});
  const reopened=await runtime.storage.openSession(stored.id);
  assert.deepEqual(reopened.session.chart[kind].events,analyzed.body.result.events);assert.equal(reopened.session.chart.bars[0].chord,'C/E');
});

test("real Python range API detects triad and session history survives storage restart and cache clearing", async (t) => {
  const backendScript = path.resolve(__dirname, "../../backend/chordpilot.py");
  const services = createChordPilotServices({ appRoot: path.resolve(__dirname, "../.."), backendScript, env: process.env,
    pythonCandidates: [{ command: process.env.CHORDPILOT_PYTHON || (process.platform === "win32" ? "py" : "python3"), prefix: process.platform === "win32" && !process.env.CHORDPILOT_PYTHON ? ["-3", backendScript] : [backendScript] }] });
  const runtime = await startTestServer(t, { services });
  const song = await uploadFixture(runtime, "triad.wav", studyWav([261.63, 329.63, 392]));
  const analyzed = await postJson(runtime, "/api/analyze-range", { mediaId: song.id, sources: ["full_mix"], start: .25, end: 1.25, options: { song_key: "C" } });
  assert.equal(analyzed.status, 200, JSON.stringify(analyzed.body));
  const result = analyzed.body.result;
  assert.ok(result.chord.startsWith("C"), result.chord);
  assert.deepEqual(result.range, [.25, 1.25]);
  assert.deepEqual(result.evidence.detected_notes.slice(0, 3).map((note) => note.note).sort(), ["C", "E", "G"]);
  const saved = await runtime.storage.saveSession({ app: "ChordPilot", version: 1, audio: song, studies: [{ id: "s1", start: .25, end: 1.25, sources: ["full_mix"], runs: [{ ...result, id: "r1" }] }] });
  runtime.storage.clearCache("analysis");
  const restarted = createStorage({ root: path.join(runtime.root, "data") }); restarted.initialize();
  const opened = await restarted.openSession(saved.id);
  assert.equal(opened.session.studies[0].runs[0].input_fingerprints.full_mix.sample_sha256, result.input_fingerprints.full_mix.sample_sha256);
  assert.equal(opened.session.studies[0].runs[0].chord, result.chord);
});

async function startTestServer(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-app-"));
  const rendererRoot = path.join(root, "renderer");
  fs.mkdirSync(rendererRoot);
  fs.writeFileSync(path.join(rendererRoot, "index.html"), "<!doctype html><title>ChordPilot test runtime</title>");
  fs.writeFileSync(path.join(rendererRoot, "styles.css"), "body { color: rebeccapurple; }");

  const storage = overrides.storage || createStorage({ root: path.join(root, "data") });
  await storage.initialize();
  const queue = overrides.queue || createSerialQueue();
  const logBroker = overrides.logBroker || createLogBroker();
  const app = createWebApp({
    rendererRoot,
    storage,
    services: overrides.services || {},
    queue,
    logBroker,
    uploadLimitBytes: overrides.uploadLimitBytes || 1024 * 1024,
    sessionUploadLimitBytes: overrides.sessionUploadLimitBytes,
    analysisProgressIntervalMs: overrides.analysisProgressIntervalMs
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  t.after(async () => {
    logBroker.close();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { root, url: `http://127.0.0.1:${port}`, storage, queue, logBroker };
}

async function postJson(runtime, route, payload) {
  const response = await fetch(`${runtime.url}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  });
  return { status: response.status, body: await response.json() };
}

async function uploadFixture(runtime, name = "song.wav", contents = "RIFF") {
  const form = new FormData();
  form.append("audio", new Blob([contents], { type: "audio/wav" }), name);
  const response = await fetch(`${runtime.url}/api/media/upload`, { method: "POST", body: form });
  assert.equal(response.status, 200);
  return (await response.json()).audio;
}

function completedChild(stdout = "{}") {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {}, end() {} };
  child.kill = () => true;
  queueMicrotask(() => {
    child.stdout.emit("data", Buffer.from(stdout));
    child.emit("close", 0);
  });
  return child;
}

async function unusedTcpPort() {
  const server = http.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

function openSse(url) {
  let resolveConnected;
  let rejectConnected;
  const connected = new Promise((resolve, reject) => {
    resolveConnected = resolve;
    rejectConnected = reject;
  });
  let resolveEvent;
  let rejectEvent;
  const event = new Promise((resolve, reject) => {
    resolveEvent = resolve;
    rejectEvent = reject;
  });
  event.catch(() => {});
  let resolveClosed;
  const closed = new Promise((resolve) => {
    resolveClosed = resolve;
  });
  const request = http.get(url, { headers: { Accept: "text/event-stream" } });
  request.once("error", (error) => {
    rejectConnected(error);
    rejectEvent(error);
    resolveClosed();
  });
  request.once("response", (response) => {
    response.setEncoding("utf8");
    resolveConnected();
    response.once("close", resolveClosed);
    response.once("data", (chunk) => {
      request.destroy();
      resolveEvent({ headers: response.headers, chunk });
    });
    response.once("error", rejectEvent);
  });
  return { connected, event, closed, close: () => request.destroy() };
}

test("health reports queue and storage readiness", async (t) => {
  const runtime = await startTestServer(t);
  const response = await fetch(`${runtime.url}/api/health`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, queue: { active: 0, queued: 0, closing: false } });
});

test("range endpoint resolves registered song sources and redacts private result fields", async (t) => {
  let call;
  const runtime = await startTestServer(t, { services: { async analyzeRange(payload) { call = payload; return { chord: "C", privatePath: "/hidden.wav" }; } } });
  const song = await uploadFixture(runtime);
  const result = await postJson(runtime, "/api/analyze-range", { mediaId: song.id, sources: ["full_mix"], start: .2, end: .8, options: {} });
  assert.equal(result.status, 200);
  assert.equal(result.body.result.chord, "C");
  assert.equal(result.body.result.privatePath, undefined);
  assert.equal(call.sourcePaths.full_mix, runtime.storage.resolveMedia(song.id).path);
  const invalid = await postJson(runtime, "/api/analyze-range", { mediaId: song.id, sources: ["bass"], start: .2, end: .8 });
  assert.equal(invalid.status, 400);
});

test("version reports application identity, version, and builtAt timestamp", async (t) => {
  const runtime = await startTestServer(t);
  const response = await fetch(`${runtime.url}/api/version`);
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.app, "ChordPilot");
  assert.equal(typeof payload.version, "string");
  assert.equal(typeof payload.builtAt, "string");
});

test("unknown API routes return stable JSON errors", async (t) => {
  const runtime = await startTestServer(t);
  const response = await fetch(`${runtime.url}/api/not-real`);
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: { code: "NOT_FOUND", message: "API route not found." } });
});

test("malformed API JSON returns a stable JSON error", async (t) => {
  const runtime = await startTestServer(t);
  const response = await fetch(`${runtime.url}/api/not-real`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{"
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: { code: "INVALID_JSON", message: "Request body must be valid JSON." }
  });
});

test("API JSON over 10 MiB returns a stable JSON error", async (t) => {
  const runtime = await startTestServer(t);
  const response = await fetch(`${runtime.url}/api/not-real`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: `{"payload":"${"x".repeat((10 * 1024 * 1024) + 1)}"}`
  });

  assert.equal(response.status, 413);
  assert.deepEqual(await response.json(), {
    error: { code: "PAYLOAD_TOO_LARGE", message: "Request body is too large." }
  });
});

test("static renderer assets serve index HTML and CSS with its MIME type", async (t) => {
  const runtime = await startTestServer(t);
  const index = await fetch(`${runtime.url}/`);
  const styles = await fetch(`${runtime.url}/styles.css`);
  const fallback = await fetch(`${runtime.url}/history-route`);

  assert.equal(index.status, 200);
  assert.match(await index.text(), /ChordPilot test runtime/);
  assert.equal(styles.status, 200);
  assert.match(styles.headers.get("content-type"), /^text\/css/);
  assert.match(await styles.text(), /rebeccapurple/);
  assert.match(await fallback.text(), /ChordPilot test runtime/);
});

test("media resolves opaque IDs and supports byte ranges", async (t) => {
  const runtime = await startTestServer(t);
  const tempPath = runtime.storage.createTempPath(".wav.part");
  fs.writeFileSync(tempPath, "RIFF");
  const media = await runtime.storage.commitMedia({ tempPath, originalName: "song.wav", kind: "source" });

  const response = await fetch(`${runtime.url}/api/media/${media.id}`, { headers: { Range: "bytes=1-2" } });
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("content-range"), "bytes 1-2/4");
  assert.equal(response.headers.get("content-disposition"), "inline; filename=\"song.wav\"");
  assert.equal(await response.text(), "IF");
});

test("media with a Unicode filename uses an ASCII-safe inline disposition", async (t) => {
  const runtime = await startTestServer(t);
  const tempPath = runtime.storage.createTempPath(".wav.part");
  fs.writeFileSync(tempPath, "RIFF");
  const media = await runtime.storage.commitMedia({
    tempPath,
    originalName: "song-🎸.wav",
    kind: "source"
  });

  const response = await fetch(`${runtime.url}/api/media/${media.id}`, { signal: AbortSignal.timeout(1_000) });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-disposition"), "inline; filename=\"song--.wav\"");
  assert.equal(await response.text(), "RIFF");
});

test("invalid media IDs use the stable JSON error shape", async (t) => {
  const runtime = await startTestServer(t);
  const response = await fetch(`${runtime.url}/api/media/not-an-id`);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: { code: "INVALID_MEDIA_ID", message: "Invalid media ID." } });
});

test("events stream log messages as server-sent events", async (t) => {
  const runtime = await startTestServer(t);
  const connection = openSse(`${runtime.url}/api/events`);
  await connection.connected;
  runtime.logBroker.publish({ level: "info", message: "ready" });

  const received = await connection.event;
  assert.match(received.headers["content-type"], /^text\/event-stream/);
  assert.equal(received.chunk, "event: log\ndata: {\"level\":\"info\",\"message\":\"ready\"}\n\n");
});

test("events unsubscribe the log listener when the client disconnects", async (t) => {
  const listeners = new Set();
  const logBroker = {
    publish(message) {
      for (const listener of listeners) listener(message);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      listeners.clear();
    }
  };
  const runtime = await startTestServer(t, { logBroker });
  const connection = openSse(`${runtime.url}/api/events`);
  await connection.connected;
  assert.equal(listeners.size, 1);

  connection.close();
  await connection.closed;
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(listeners.size, 0);
});

test("events redact private paths while retaining harmless progress text", async (t) => {
  const runtime = await startTestServer(t);
  const connection = openSse(`${runtime.url}/api/events`);
  await connection.connected;
  runtime.logBroker.publish({
    level: "info",
    message: "analysis: /data/media/id.wav via /opt/chordpilot-venv/bin/python from C:\\Users\\Alice\\song.wav and file:///home/fujia/secret.wav; progress 50% complete",
    details: ["cache: /home/fujia/ChordPilot/cache", "demucs: 2/4 stems complete"]
  });

  const received = await connection.event;
  const data = received.chunk.split("data: ")[1].trim();
  const payload = JSON.parse(data);
  assert.equal(payload.level, "info");
  assert.match(payload.message, /^analysis:/);
  assert.match(payload.message, /progress 50% complete$/);
  assert.match(payload.message, /\[path\]/);
  assert.equal(payload.message.includes("/data/media/id.wav"), false);
  assert.equal(payload.message.includes("/opt/chordpilot-venv/bin/python"), false);
  assert.equal(payload.message.includes("C:\\Users\\Alice"), false);
  assert.equal(payload.message.includes("file:///home/fujia"), false);
  assert.equal(payload.details[0].includes("/home/fujia"), false);
  assert.equal(payload.details[1], "demucs: 2/4 stems complete");
});

test("upload rejects unsupported audio extensions and files over the configured limit", async (t) => {
  const runtime = await startTestServer(t, { uploadLimitBytes: 4 });
  const unsupported = new FormData();
  unsupported.append("audio", new Blob(["RIFF"]), "song.txt");
  const unsupportedResponse = await fetch(`${runtime.url}/api/media/upload`, { method: "POST", body: unsupported });
  assert.equal(unsupportedResponse.status, 400);
  assert.deepEqual(await unsupportedResponse.json(), {
    error: { code: "UNSUPPORTED_AUDIO_FORMAT", message: "Upload an MP3, WAV, AIF, AIFF, FLAC, or M4A audio file." }
  });

  const oversized = new FormData();
  oversized.append("audio", new Blob(["RIFF!"]), "song.wav");
  const oversizedResponse = await fetch(`${runtime.url}/api/media/upload`, { method: "POST", body: oversized });
  assert.equal(oversizedResponse.status, 413);
  assert.deepEqual(await oversizedResponse.json(), {
    error: { code: "FILE_TOO_LARGE", message: "Uploaded file is too large." }
  });
  assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "tmp")), []);
});

test("upload accepts every planned web audio format", async (t) => {
  const runtime = await startTestServer(t);

  for (const extension of ["mp3", "wav", "aif", "aiff", "flac", "m4a"]) {
    const form = new FormData();
    form.append("audio", new Blob(["audio"]), `song.${extension}`);
    const response = await fetch(`${runtime.url}/api/media/upload`, { method: "POST", body: form });
    assert.equal(response.status, 200, `${extension} should be accepted`);
  }
});

test("upload rejects AAC and OGG outside the planned web allowlist", async (t) => {
  const runtime = await startTestServer(t);

  for (const extension of ["aac", "ogg"]) {
    const form = new FormData();
    form.append("audio", new Blob(["audio"]), `song.${extension}`);
    const response = await fetch(`${runtime.url}/api/media/upload`, { method: "POST", body: form });
    assert.equal(response.status, 400, `${extension} should be rejected`);
    assert.equal((await response.json()).error.code, "UNSUPPORTED_AUDIO_FORMAT");
  }
});

test("upload commits audio before building a public audio response", async (t) => {
  const calls = [];
  const runtime = await startTestServer(t, {
    services: {
      buildAudioPayload: async (audioPath) => {
        calls.push(audioPath);
        return { path: audioPath, title: "Uploaded Song" };
      }
    }
  });

  const audio = await uploadFixture(runtime, "song.wav");
  assert.equal(calls[0], runtime.storage.resolveMedia(audio.id).path);
  assert.equal(audio.title, "Uploaded Song");
  assert.equal(audio.path, undefined);
  assert.match(audio.url, /^\/api\/media\//);
});

test("metadata resolves an audio ID to a private service record", async (t) => {
  const calls = [];
  const runtime = await startTestServer(t, {
    services: {
      lookupAudioMetadata: async (audio) => {
        calls.push(audio);
        return { title: "Found Song", path: "/not-for-the-browser" };
      }
    }
  });
  const audio = await uploadFixture(runtime);

  const response = await postJson(runtime, "/api/metadata", { audio: { id: audio.id, title: "Client title" } });
  assert.equal(response.status, 200);
  assert.equal(calls[0].path, runtime.storage.resolveMedia(audio.id).path);
  assert.equal(response.body.metadata.title, "Found Song");
  assert.equal(response.body.metadata.path, undefined);
});

test("internal API errors use a stable envelope without filesystem paths", async (t) => {
  const runtime = await startTestServer(t, {
    services: {
      lookupAudioMetadata: async () => {
        throw new Error("Could not read /data/chordpilot/media/private-song.wav");
      }
    }
  });
  const audio = await uploadFixture(runtime);

  const response = await postJson(runtime, "/api/metadata", { audio: { id: audio.id } });
  assert.equal(response.status, 500);
  assert.deepEqual(response.body, {
    error: { code: "INTERNAL_ERROR", message: "An unexpected server error occurred." }
  });
  assert.equal(JSON.stringify(response.body).includes("/data/chordpilot"), false);
});

test("YouTube import queues the service result and registers cover media", async (t) => {
  const runtime = await startTestServer(t, {
    services: {
      downloadYoutubeAudio: async () => {
        const audioPath = path.join(runtime.root, "download.mp3");
        const coverPath = path.join(runtime.root, "cover.jpg");
        fs.writeFileSync(audioPath, "ID3");
        fs.writeFileSync(coverPath, "JPEG");
        return { path: audioPath, name: "download.mp3", title: "Downloaded", coverPath };
      }
    }
  });

  const response = await postJson(runtime, "/api/youtube", { url: "https://www.youtube.com/watch?v=abc" });
  assert.equal(response.status, 200);
  assert.equal(response.body.audio.title, "Downloaded");
  assert.equal(response.body.audio.path, undefined);
  assert.equal(response.body.audio.cover.path, undefined);
  assert.match(response.body.audio.cover.url, /^\/api\/media\//);
});

test("preview resolves its input media and registers the generated result", async (t) => {
  const calls = [];
  const runtime = await startTestServer(t, {
    services: {
      processAudioPreview: async (payload) => {
        calls.push(payload);
        const previewPath = path.join(runtime.root, "preview.wav");
        fs.writeFileSync(previewPath, "RIFF");
        return { path: previewPath, semitones: 3, tempoRate: 1.2 };
      }
    }
  });
  const audio = await uploadFixture(runtime);

  const response = await postJson(runtime, "/api/preview", { mediaId: audio.id, semitones: 3, tempoRate: 1.2 });
  assert.equal(response.status, 200);
  assert.equal(calls[0].audioPath, runtime.storage.resolveMedia(audio.id).path);
  assert.equal(response.body.preview.path, undefined);
  assert.equal(response.body.preview.semitones, 3);
  assert.equal(response.body.preview.tempoRate, 1.2);
  assert.match(response.body.preview.url, /^\/api\/media\//);
});

test("analysis serializes jobs and hides registered stem paths", async (t) => {
  const started = [];
  let releaseFirst;
  let markFirstStarted;
  const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
  const firstStarted = new Promise((resolve) => { markFirstStarted = resolve; });
  const runtime = await startTestServer(t, {
    services: {
      analyze: async (payload) => {
        started.push(payload);
        if (started.length === 1) {
          markFirstStarted();
          await firstGate;
        }
        const stemPath = path.join(runtime.root, `stem-${started.length}.wav`);
        fs.writeFileSync(stemPath, "RIFF");
        return {
          title: "Song",
          bars: [],
          path: "/never-public",
          stems: {
            ok: true,
            directory: path.join(runtime.root, "analysis-cache"),
            stems: [{ name: "bass", path: stemPath }]
          }
        };
      }
    }
  });
  const audio = await uploadFixture(runtime);
  const first = postJson(runtime, "/api/analyze", { mediaId: audio.id, mode: "fast", options: {} });
  await firstStarted;
  const second = postJson(runtime, "/api/analyze", { mediaId: audio.id, mode: "fast", options: {} });
  while (runtime.queue.state().queued !== 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.equal(started.length, 1);
  releaseFirst();

  const [firstResponse, secondResponse] = await Promise.all([first, second]);
  assert.equal(started[0].audioPath, runtime.storage.resolveMedia(audio.id).path);
  assert.equal(started.length, 2);
  for (const response of [firstResponse, secondResponse]) {
    assert.equal(response.status, 200);
    assert.equal(response.body.chart.path, undefined);
    assert.equal(response.body.chart.stems.directory, undefined);
    assert.equal(JSON.stringify(response.body).includes(path.join(runtime.root, "analysis-cache")), false);
    assert.equal(response.body.chart.stems.stems[0].path, undefined);
    assert.match(response.body.chart.stems.stems[0].url, /^\/api\/media\//);
  }
});

test("analysis publishes queued, active, backend, and terminal lifecycle progress in order", async (t) => {
  let runtime;
  runtime = await startTestServer(t, {
    services: {
      analyze: async () => {
        runtime.logBroker.publish("analyze: /data/media/private-source.wav");
        return { title: "Song", bars: [] };
      }
    }
  });
  const messages = [];
  runtime.logBroker.subscribe((message) => messages.push(message));
  const audio = await uploadFixture(runtime);

  const response = await postJson(runtime, "/api/analyze", {
    mediaId: audio.id,
    mode: "high-quality",
    options: {}
  });

  assert.equal(response.status, 200);
  assert.equal(messages[0], "analysis: queued");
  assert.equal(messages[1], "analysis: started");
  assert.equal(messages[2], "analyze: [path]");
  assert.match(messages[3], /^analysis: complete \([0-9]+(?:\.[0-9])?s\)$/);
  assert.equal(messages.length, 4);
});

test("analysis publishes one safe failed terminal event without service error details", async (t) => {
  const privateError = "Demucs failed at /data/cache/private/song.wav: raw child stderr secret";
  const runtime = await startTestServer(t, {
    services: {
      analyze: async () => {
        throw new Error(privateError);
      }
    }
  });
  const messages = [];
  runtime.logBroker.subscribe((message) => messages.push(message));
  const audio = await uploadFixture(runtime);

  const response = await postJson(runtime, "/api/analyze", {
    mediaId: audio.id,
    mode: "high-quality",
    options: {}
  });

  assert.equal(response.status, 500);
  assert.deepEqual(response.body, {
    error: { code: "INTERNAL_ERROR", message: "An unexpected server error occurred." }
  });
  assert.equal(messages[0], "analysis: queued");
  assert.equal(messages[1], "analysis: started");
  assert.match(messages[2], /^analysis: failed \([0-9]+(?:\.[0-9])?s\): Analysis could not be completed\.$/);
  assert.equal(messages.filter((message) => /^analysis: (?:complete|failed)/.test(message)).length, 1);
  assert.equal(messages.some((message) => String(message).includes("/data/cache")), false);
  assert.equal(messages.some((message) => String(message).includes("raw child stderr")), false);
  assert.equal(messages.length, 3);
});

test("analysis periodically confirms a quiet active job is still running", async (t) => {
  let releaseAnalysis;
  t.after(() => releaseAnalysis?.());
  const runtime = await startTestServer(t, {
    analysisProgressIntervalMs: 10,
    services: {
      analyze: () => new Promise((resolve) => {
        releaseAnalysis = () => resolve({ title: "Song", bars: [] });
      })
    }
  });
  const messages = [];
  let resolveHeartbeat;
  const heartbeat = new Promise((resolve) => { resolveHeartbeat = resolve; });
  runtime.logBroker.subscribe((message) => {
    messages.push(message);
    if (String(message).startsWith("analysis: still running")) resolveHeartbeat();
  });
  const audio = await uploadFixture(runtime);
  const request = postJson(runtime, "/api/analyze", {
    mediaId: audio.id,
    mode: "high-quality",
    options: {}
  });

  await Promise.race([
    heartbeat,
    new Promise((_, reject) => setTimeout(() => reject(new Error("missing active-analysis progress")), 150))
  ]);
  assert.equal(messages[0], "analysis: queued");
  assert.equal(messages[1], "analysis: started");
  assert.match(messages[2], /^analysis: still running \([0-9]+(?:\.[0-9])?s elapsed\)$/);

  releaseAnalysis();
  const response = await request;
  assert.equal(response.status, 200);
  assert.match(messages.at(-1), /^analysis: complete \([0-9]+(?:\.[0-9])?s\)$/);
});

async function importSessionFixture(runtime, session, name = "session.chordpilot-session.json") {
  const form = new FormData();
  form.append("session", new Blob([JSON.stringify(session)], { type: "application/json" }), name);
  return fetch(`${runtime.url}/api/sessions/import`, { method: "POST", body: form });
}

test("session save rejects an incompatible portable session schema", async (t) => {
  const runtime = await startTestServer(t);

  for (const session of [
    { app: "Not ChordPilot", version: 1 },
    { app: "ChordPilot", version: 2 },
    { app: "ChordPilot", version: 1, chart: [] },
    { app: "ChordPilot", version: 1, audio: [] },
    { app: "ChordPilot", version: 1, analysis: [] },
    { app: "ChordPilot", version: 1, ui: [] }
  ]) {
    const response = await postJson(runtime, "/api/sessions", session);
    assert.equal(response.status, 400);
    assert.deepEqual(response.body, {
      error: { code: "INVALID_SESSION", message: "Session data is invalid." }
    });
  }
});

test("session save returns an opaque recent-session path and portable download", async (t) => {
  const runtime = await startTestServer(t);
  const response = await postJson(runtime, "/api/sessions", {
    app: "ChordPilot",
    version: 1,
    audio: null,
    chart: { title: "LAN Song", bars: [], path: "/private/chart.json" }
  });

  assert.equal(response.status, 200);
  const saved = response.body;
  assert.match(saved.path, /^[a-f0-9-]{36}$/);
  assert.equal(saved.path, saved.id);
  assert.match(saved.downloadUrl, new RegExp(`/api/sessions/${saved.id}/download$`));
  assert.equal(JSON.stringify(saved).includes("/private/chart.json"), false);

  const download = await fetch(`${runtime.url}${saved.downloadUrl}`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("content-disposition"), "attachment; filename=\"LAN Song.chordpilot-session.json\"");
  assert.equal((await download.json()).chart.path, undefined);
});

test("stored sessions list newest first and opening hydrates a missing source safely", async (t) => {
  let tick = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-session-order-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storage = createStorage({
    root: path.join(root, "data"),
    now: () => `2026-09-01T00:00:0${++tick}.000Z`
  });
  const runtime = await startTestServer(t, { storage });
  const missingId = "11111111-1111-4111-8111-111111111111";
  const first = await postJson(runtime, "/api/sessions", {
    app: "ChordPilot", version: 1, chart: { title: "First", bars: [] }
  });
  const second = await postJson(runtime, "/api/sessions", {
    app: "ChordPilot", version: 1,
    audio: { id: missingId, name: "gone.wav", extension: "wav", kind: "source" },
    chart: { title: "Second", bars: [] }
  });

  const list = await fetch(`${runtime.url}/api/sessions`);
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).sessions.map((item) => item.title), ["Second", "First"]);

  const opened = await fetch(`${runtime.url}/api/sessions/${second.body.id}`);
  assert.equal(opened.status, 200);
  const payload = await opened.json();
  assert.equal(payload.path, second.body.id);
  assert.equal(payload.session.audio.exists, false);
  assert.equal(payload.session.audio.path, undefined);
  assert.equal(JSON.stringify(payload).includes(path.join(root, "data")), false);
  assert.equal(first.status, 200);
});

test("storage API reports public usage and queue state without paths", async (t) => {
  const runtime = await startTestServer(t);
  const audio = await uploadFixture(runtime, "song.wav", "AUDIO");
  await postJson(runtime, "/api/sessions", { app: "ChordPilot", version: 1, audio });
  fs.writeFileSync(path.join(runtime.root, "data", "cache", "analysis", "result.json"), "CACHE");

  const response = await fetch(`${runtime.url}/api/storage`);
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.deepEqual(payload.queue, { active: 0, queued: 0, closing: false });
  assert.equal(payload.storage.media.count, 1);
  assert.equal(payload.storage.media.bytes, 5);
  assert.equal(payload.storage.sessions.count, 1);
  assert.equal(payload.storage.analysis.bytes, 5);
  assert.equal(JSON.stringify(payload).includes(runtime.root), false);
});

test("session delete API validates opaque IDs and preserves media", async (t) => {
  const runtime = await startTestServer(t);
  const audio = await uploadFixture(runtime, "song.wav", "AUDIO");
  const saved = await postJson(runtime, "/api/sessions", { app: "ChordPilot", version: 1, audio });

  const deleted = await fetch(`${runtime.url}/api/sessions/${saved.body.id}`, { method: "DELETE" });
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).deleted, true);
  assert.equal((await fetch(`${runtime.url}/api/sessions/${saved.body.id}`)).status, 404);
  assert.equal(await (await fetch(`${runtime.url}/api/media/${audio.id}`)).text(), "AUDIO");

  const missing = await fetch(`${runtime.url}/api/sessions/${saved.body.id}`, { method: "DELETE" });
  assert.equal(missing.status, 404);
  assert.deepEqual(await missing.json(), { error: { code: "SESSION_NOT_FOUND", message: "Session not found." } });
  const invalid = await fetch(`${runtime.url}/api/sessions/not-an-id`, { method: "DELETE" });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: { code: "INVALID_SESSION_ID", message: "Invalid session ID." } });
});

test("cache clear API scopes deletion and refuses work in progress", async (t) => {
  const runtime = await startTestServer(t);
  const cache = path.join(runtime.root, "data", "cache");
  fs.writeFileSync(path.join(cache, "analysis", "result.json"), "ANALYSIS");
  fs.writeFileSync(path.join(cache, "torch", "model.bin"), "MODEL");
  fs.writeFileSync(path.join(runtime.root, "data", "media", "keep.wav"), "MEDIA");

  const cleared = await fetch(`${runtime.url}/api/storage/cache/analysis`, { method: "DELETE" });
  assert.equal(cleared.status, 200);
  const clearedPayload = await cleared.json();
  assert.equal(clearedPayload.cleared, "analysis");
  assert.deepEqual(fs.readdirSync(path.join(cache, "analysis")), []);
  assert.equal(fs.readFileSync(path.join(cache, "torch", "model.bin"), "utf8"), "MODEL");
  assert.equal(fs.readFileSync(path.join(runtime.root, "data", "media", "keep.wav"), "utf8"), "MEDIA");

  const invalid = await fetch(`${runtime.url}/api/storage/cache/everything`, { method: "DELETE" });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: { code: "INVALID_CACHE_SCOPE", message: "Invalid cache scope." } });

  const busyRuntime = await startTestServer(t, {
    queue: { state: () => ({ active: 1, queued: 0, closing: false }) }
  });
  const busyCache = path.join(busyRuntime.root, "data", "cache", "torch", "model.bin");
  fs.writeFileSync(busyCache, "KEEP");
  const busy = await fetch(`${busyRuntime.url}/api/storage/cache/all`, { method: "DELETE" });
  assert.equal(busy.status, 409);
  assert.deepEqual(await busy.json(), { error: { code: "WORK_IN_PROGRESS", message: "Wait for current work to finish before clearing caches." } });
  assert.equal(fs.readFileSync(busyCache, "utf8"), "KEEP");
});

test("session import validates portable JSON before saving and removes the temporary upload", async (t) => {
  const runtime = await startTestServer(t);
  const importedResponse = await importSessionFixture(runtime, {
    app: "ChordPilot", version: 1, chart: { title: "Imported", bars: [] }
  });
  assert.equal(importedResponse.status, 200);
  const imported = await importedResponse.json();
  assert.equal(imported.session.chart.title, "Imported");
  assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "tmp")), []);

  const malformed = new FormData();
  malformed.append("session", new Blob(["{"], { type: "application/json" }), "broken.json");
  const malformedResponse = await fetch(`${runtime.url}/api/sessions/import`, { method: "POST", body: malformed });
  assert.equal(malformedResponse.status, 400);
  assert.deepEqual(await malformedResponse.json(), {
    error: { code: "INVALID_SESSION", message: "Session data is invalid." }
  });
  assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "tmp")), []);
});

test("large session round trip retains media and chart data through disk upload", async (t) => {
  const runtime = await startTestServer(t);
  const audio = await uploadFixture(runtime, "mix.wav", "MIX");
  const notes = "音".repeat(4 * 1024 * 1024);
  const session = { app: "ChordPilot", version: 1, audio, ui: { currentTime: 2 },
    chart: { title: "Large chart", bars: [{ start: 0, chord: "C/E", notes }] } };
  assert.equal((await postJson(runtime, "/api/sessions", session)).status, 413);
  const imported = await importSessionFixture(runtime, session);
  assert.equal(imported.status, 200);
  const { id } = await imported.json();
  const reopened = await (await fetch(`${runtime.url}/api/sessions/${id}`)).json();
  assert.equal(reopened.session.audio.id, audio.id);
  assert.equal(reopened.session.chart.bars[0].notes, notes);
  assert.equal(reopened.session.ui.currentTime, 2);
  assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "tmp")), []);
});

test("session upload has a separate finite cap and removes an oversized temporary file", async (t) => {
  const runtime = await startTestServer(t, {sessionUploadLimitBytes:32*1024*1024});
  const form = new FormData();
  form.append("session", new Blob([Buffer.alloc((32 * 1024 * 1024) + 1)]), "oversize.json");
  const result = await fetch(`${runtime.url}/api/sessions/import`, { method: "POST", body: form });
  assert.equal(result.status, 413);
  assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "tmp")), []);
  assert.deepEqual(runtime.storage.listSessions(), []);
});

test("session save strips client filesystem paths while retaining opaque media references", async (t) => {
  const runtime = await startTestServer(t);
  const known = await uploadFixture(runtime, "known.wav", "KNOWN");
  const outsidePath = path.join(runtime.root, "outside.wav");
  const relativePath = path.relative(process.cwd(), outsidePath);
  const fileUri = `file://${outsidePath}`;
  const driveRelativeSource = "C:private";
  const driveRelativeFile = "D:secret";
  const unknownId = "11111111-1111-4111-8111-111111111111";
  const unknownCoverId = "22222222-2222-4222-8222-222222222222";
  fs.writeFileSync(outsidePath, "PRIVATE");

  const response = await postJson(runtime, "/api/sessions", {
    app: "ChordPilot",
    version: 1,
    audio: {
      id: known.id,
      path: outsidePath,
      source_path: relativePath,
      cover: { id: unknownCoverId, path: outsidePath, source_path: relativePath },
      coverPath: outsidePath
    },
    audioPreview: {
      id: unknownId,
      path: outsidePath,
      stems: { stems: [{ id: unknownId, path: outsidePath, source_path: outsidePath }] }
    },
    analysis: { source: driveRelativeSource },
    ui: { file: driveRelativeFile },
    chart: {
      bars: [{ evidence: { source: "confidence-model" } }],
      lyrics: { source: "manual transcription" },
      source: fileUri,
      file: relativePath,
      previewSourceUri: fileUri,
      src: relativePath,
      pathToAudio: outsidePath,
      fileLocation: relativePath,
      stems: { stems: [{ id: unknownId, path: outsidePath, source_path: outsidePath }] }
    }
  });

  assert.equal(response.status, 200);
  assert.equal(response.body.session.audio.id, known.id);
  assert.equal(response.body.session.audio.url, `/api/media/${known.id}`);
  assert.equal(response.body.session.audio.cover.id, unknownCoverId);
  assert.equal(response.body.session.audio.cover.exists, false);
  assert.equal(response.body.session.audioPreview.id, unknownId);
  assert.equal(response.body.session.audioPreview.exists, false);
  assert.equal(response.body.session.chart.stems.stems[0].exists, false);
  assert.equal(response.body.session.chart.lyrics.source, "manual transcription");
  assert.equal(response.body.session.chart.bars[0].evidence.source, "confidence-model");
  assert.equal(response.body.session.chart.source, undefined);
  assert.equal(response.body.session.chart.file, undefined);
  assert.equal(response.body.session.chart.previewSourceUri, undefined);
  assert.equal(response.body.session.chart.src, undefined);
  assert.equal(response.body.session.chart.pathToAudio, undefined);
  assert.equal(response.body.session.chart.fileLocation, undefined);
  assert.equal(JSON.stringify(response.body).includes(outsidePath), false);
  assert.equal(JSON.stringify(response.body).includes(relativePath), false);
  assert.equal(JSON.stringify(response.body).includes(fileUri), false);
  assert.equal(JSON.stringify(response.body).includes(driveRelativeSource), false);
  assert.equal(JSON.stringify(response.body).includes(driveRelativeFile), false);
  assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "generated")), []);
  assert.equal((await fetch(`${runtime.url}/api/media/${known.id}`)).status, 200);
  assert.equal(await (await fetch(`${runtime.url}/api/media/${known.id}`)).text(), "KNOWN");
  const list = await fetch(`${runtime.url}/api/sessions`);
  const opened = await fetch(`${runtime.url}/api/sessions/${response.body.id}`);
  const downloaded = await fetch(`${runtime.url}${response.body.downloadUrl}`);
  const listBody = await list.json();
  const openedBody = await opened.json();
  const downloadedBody = await downloaded.json();
  for (const payload of [listBody, openedBody, downloadedBody]) {
    assert.equal(JSON.stringify(payload).includes(outsidePath), false);
    assert.equal(JSON.stringify(payload).includes(relativePath), false);
    assert.equal(JSON.stringify(payload).includes(fileUri), false);
    assert.equal(JSON.stringify(payload).includes(driveRelativeSource), false);
    assert.equal(JSON.stringify(payload).includes(driveRelativeFile), false);
  }
  for (const session of [openedBody.session, downloadedBody]) {
    assert.equal(session.chart.lyrics.source, "manual transcription");
    assert.equal(session.chart.bars[0].evidence.source, "confidence-model");
  }
});

test("session import strips relative filesystem paths without importing their contents", async (t) => {
  const runtime = await startTestServer(t);
  const outsidePath = path.join(runtime.root, "outside.wav");
  const relativePath = path.relative(process.cwd(), outsidePath);
  const fileUri = `file://${outsidePath}`;
  const driveRelativeSource = "C:private";
  const driveRelativeFile = "D:secret";
  fs.writeFileSync(outsidePath, "PRIVATE");

  const response = await importSessionFixture(runtime, {
    app: "ChordPilot",
    version: 1,
    audio: { path: outsidePath, source_path: relativePath, coverPath: outsidePath },
    audioPreview: { path: outsidePath, source_path: relativePath, stems: { stems: [{ path: outsidePath, source_path: relativePath }] } },
    analysis: { source: driveRelativeSource },
    ui: { file: driveRelativeFile },
    chart: {
      bars: [{ evidence: { source: "confidence-model" } }],
      lyrics: { source: "manual transcription" },
      path: outsidePath,
      source: fileUri,
      file: relativePath,
      previewSourceUri: fileUri,
      src: relativePath,
      pathToAudio: outsidePath,
      fileLocation: relativePath,
      stems: { stems: [{ path: outsidePath, source_path: relativePath }] }
    }
  });

  assert.equal(response.status, 200);
  const imported = await response.json();
  assert.equal(imported.session.audio, null);
  assert.equal(imported.session.audioPreview.id, undefined);
  assert.equal(imported.session.chart.stems.stems[0].path, undefined);
  assert.equal(imported.session.chart.lyrics.source, "manual transcription");
  assert.equal(imported.session.chart.bars[0].evidence.source, "confidence-model");
  assert.equal(imported.session.chart.source, undefined);
  assert.equal(imported.session.chart.file, undefined);
  assert.equal(imported.session.chart.previewSourceUri, undefined);
  assert.equal(imported.session.chart.src, undefined);
  assert.equal(imported.session.chart.pathToAudio, undefined);
  assert.equal(imported.session.chart.fileLocation, undefined);
  assert.equal(JSON.stringify(imported).includes(relativePath), false);
  assert.equal(JSON.stringify(imported).includes(outsidePath), false);
  assert.equal(JSON.stringify(imported).includes(driveRelativeSource), false);
  assert.equal(JSON.stringify(imported).includes(driveRelativeFile), false);
  assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "media")), []);
  assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "generated")), []);
  const list = await fetch(`${runtime.url}/api/sessions`);
  const opened = await fetch(`${runtime.url}/api/sessions/${imported.id}`);
  const downloaded = await fetch(`${runtime.url}${imported.downloadUrl}`);
  const listBody = await list.json();
  const openedBody = await opened.json();
  const downloadedBody = await downloaded.json();
  for (const payload of [listBody, openedBody, downloadedBody]) {
    assert.equal(JSON.stringify(payload).includes(outsidePath), false);
    assert.equal(JSON.stringify(payload).includes(relativePath), false);
    assert.equal(JSON.stringify(payload).includes(fileUri), false);
    assert.equal(JSON.stringify(payload).includes(driveRelativeSource), false);
    assert.equal(JSON.stringify(payload).includes(driveRelativeFile), false);
  }
  for (const session of [openedBody.session, downloadedBody]) {
    assert.equal(session.chart.lyrics.source, "manual transcription");
    assert.equal(session.chart.bars[0].evidence.source, "confidence-model");
  }
});

test("session import rejects extra multipart fields with a stable session-upload error", async (t) => {
  const runtime = await startTestServer(t);
  const form = new FormData();
  form.append("session", new Blob([JSON.stringify({ app: "ChordPilot", version: 1 })]), "session.json");
  form.append("extra", "x".repeat(1024 * 1024));

  const response = await fetch(`${runtime.url}/api/sessions/import`, { method: "POST", body: form });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: { code: "INVALID_SESSION_UPLOAD", message: "Upload exactly one session file in the session field." }
  });
  assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "tmp")), []);
});

test("chart export permits supported formats, queues generation, and returns an opaque download", async (t) => {
  const calls = [];
  const runtime = await startTestServer(t, {
    services: {
      exportChart: async ({ chart, format, outputPath }) => {
        calls.push({ chart, format, outputPath });
        fs.writeFileSync(outputPath, `chart:${format}`);
        return { path: outputPath, format };
      }
    }
  });

  for (const format of ["txt", "csv", "json", "musicxml", "midi"]) {
    const response = await postJson(runtime, "/api/exports/chart", {
      chart: { title: "Export Song", bars: [], path: "/private/chart.json" }, format
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.format, format);
    assert.match(response.body.downloadUrl, /^\/api\/media\/[a-f0-9-]{36}$/);
    assert.match(response.body.filename, new RegExp(`\\.${format === "midi" ? "mid" : format}$`));
    assert.equal(JSON.stringify(response.body).includes("/private/chart.json"), false);
  }
  assert.equal(calls.length, 5);
  assert.equal(calls.every((call) => call.outputPath.startsWith(path.join(runtime.root, "data", "generated"))), true);
  assert.equal(calls.every((call) => call.outputPath.includes(".part.") && call.outputPath.endsWith(`.${call.format}`)), true);

  const drums = await postJson(runtime, "/api/exports/chart", {
    chart: { title: "Export Song", bars: [], midi_track: "drums" }, format: "midi"
  });
  assert.equal(drums.status, 200);
  assert.equal(drums.body.filename, "Export Song - drums.mid");
  assert.equal(calls.at(-1).chart.midi_track, "drums");

  const unsupported = await postJson(runtime, "/api/exports/chart", { chart: { bars: [] }, format: "pdf" });
  assert.equal(unsupported.status, 400);
  assert.deepEqual(unsupported.body, {
    error: { code: "UNSUPPORTED_CHART_FORMAT", message: "Unsupported chart export format." }
  });
});

test("audio export resolves opaque sources and rejects unsupported formats without exposing paths", async (t) => {
  const calls = [];
  const runtime = await startTestServer(t, {
    services: {
      exportAudioTrack: async ({ sourcePath, outputPath, format }) => {
        calls.push({ sourcePath, outputPath, format });
        fs.writeFileSync(outputPath, `audio:${format}`);
        return { path: outputPath, format };
      }
    }
  });
  const audio = await uploadFixture(runtime, "source.wav");

  for (const format of ["wav", "mp3", "flac", "m4a"]) {
    const response = await postJson(runtime, "/api/exports/audio", { mediaId: audio.id, format });
    assert.equal(response.status, 200);
    assert.equal(response.body.format, format);
    assert.match(response.body.downloadUrl, /^\/api\/media\/[a-f0-9-]{36}$/);
    assert.match(response.body.filename, new RegExp(`\\.${format}$`));
    assert.equal(JSON.stringify(response.body).includes(runtime.root), false);
  }
  assert.equal(calls.length, 4);
  assert.equal(calls.every((call) => call.sourcePath === runtime.storage.resolveMedia(audio.id).path), true);
  assert.equal(calls.every((call) => call.outputPath.startsWith(path.join(runtime.root, "data", "generated"))), true);
  assert.equal(calls.every((call) => call.outputPath.includes(".part.") && call.outputPath.endsWith(`.${call.format}`)), true);

  const unsupported = await postJson(runtime, "/api/exports/audio", { mediaId: audio.id, format: "ogg" });
  assert.equal(unsupported.status, 400);
  assert.deepEqual(unsupported.body, {
    error: { code: "UNSUPPORTED_AUDIO_FORMAT", message: "Unsupported audio export format." }
  });
});

test("audio export removes a failed generated part file and redacts its service error", async (t) => {
  const runtime = await startTestServer(t, {
    services: {
      exportAudioTrack: async ({ outputPath }) => {
        fs.writeFileSync(outputPath, "partial audio");
        throw new Error(`ffmpeg could not write ${outputPath}`);
      }
    }
  });
  const audio = await uploadFixture(runtime, "source.wav");

  const response = await postJson(runtime, "/api/exports/audio", { mediaId: audio.id, format: "wav" });
  assert.equal(response.status, 500);
  assert.deepEqual(response.body, {
    error: { code: "INTERNAL_ERROR", message: "An unexpected server error occurred." }
  });
  assert.equal(JSON.stringify(response.body).includes(runtime.root), false);
  assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "generated")), []);
});

test("environment defaults parse without starting the HTTP server", () => {
  const config = parseWebEnvironment({});
  let bundledFfmpeg;
  try { bundledFfmpeg = require("ffmpeg-static"); } catch (_error) {}

  assert.deepEqual(config, {
    host: "0.0.0.0",
    port: 3000,
    dataRoot: path.resolve(".chordpilot-data"),
    cacheDir: path.resolve(".chordpilot-data", "cache"),
    uploadLimitBytes: 512 * 1024 * 1024,
    sessionUploadLimitBytes: 96 * 1024 * 1024,
    pythonPath: process.platform === "win32" ? "python" : "python3",
    ffmpegPath: bundledFfmpeg && fs.existsSync(bundledFfmpeg) ? bundledFfmpeg : "ffmpeg",
    ytDlpPath: "yt-dlp"
  });
});

test("runtime composition applies custom environment and shares backend logs", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-runtime-"));
  const dataRoot = path.join(root, "persistent-data");
  const calls = [];
  const runtime = createWebRuntime({
    HOST: "127.0.0.1",
    PORT: "43123",
    CHORDPILOT_DATA_ROOT: dataRoot,
    CHORDPILOT_UPLOAD_LIMIT_BYTES: "4096",
    CHORDPILOT_SESSION_UPLOAD_LIMIT_BYTES: "8192",
    CHORDPILOT_PYTHON: "configured-python",
    CHORDPILOT_FFMPEG: "configured-ffmpeg",
    CHORDPILOT_YTDLP: "configured-yt-dlp",
    CHORDPILOT_CACHE_DIR: path.join(dataRoot, "analysis-cache"),
    CHORDPILOT_AUTO_INSTALL_DEMUCS: "0"
  }, {
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return completedChild(JSON.stringify({ title: "Composed" }));
    }
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.equal(runtime.server.listening, false);
  assert.deepEqual(runtime.config, {
    host: "127.0.0.1",
    port: 43123,
    dataRoot: path.resolve(dataRoot),
    cacheDir: path.resolve(dataRoot, "analysis-cache"),
    uploadLimitBytes: 4096,
    sessionUploadLimitBytes: 8192,
    pythonPath: "configured-python",
    ffmpegPath: "configured-ffmpeg",
    ytDlpPath: "configured-yt-dlp"
  });
  for (const directory of ["media", "generated", "sessions", "cache", "tmp"]) {
    assert.equal(fs.statSync(path.join(dataRoot, directory)).isDirectory(), true);
  }

  const messages = [];
  const unsubscribe = runtime.logBroker.subscribe((message) => messages.push(message));
  const audioPath = path.join(root, "audio.wav");
  fs.writeFileSync(audioPath, "fixture");
  const chart = await runtime.services.analyze({ audioPath, mode: "fast" });
  unsubscribe();

  assert.equal(chart.title, "Composed");
  assert.deepEqual(messages, ["backend: trying configured-python", "backend: complete"]);
  assert.equal(calls[0].command, "configured-python");
  assert.equal(calls[0].options.env.CHORDPILOT_CACHE_DIR, path.join(dataRoot, "analysis-cache"));
  assert.equal(calls[0].options.env.CHORDPILOT_AUTO_INSTALL_DEMUCS, "0");
  assert.equal(calls[0].options.env.CHORDPILOT_FFMPEG, "configured-ffmpeg");
  assert.equal(calls[0].options.env.TORCH_HOME, path.join(dataRoot, "analysis-cache", "torch"));
});

test("environment rejects invalid numeric values", () => {
  for (const [name, value] of [
    ["PORT", "0"],
    ["PORT", "65536"],
    ["PORT", "not-a-number"],
    ["CHORDPILOT_UPLOAD_LIMIT_BYTES", "-1"],
    ["CHORDPILOT_UPLOAD_LIMIT_BYTES", "1.5"],
    ["CHORDPILOT_SESSION_UPLOAD_LIMIT_BYTES", "0"],
    ["CHORDPILOT_SESSION_UPLOAD_LIMIT_BYTES", "134217729"]
  ]) {
    assert.throws(() => parseWebEnvironment({ [name]: value }), new RegExp(`${name} must be a positive integer`));
  }
});

test("shutdown is idempotent, closes the queue before HTTP, terminates children, and closes SSE", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-shutdown-"));
  const port = await unusedTcpPort();
  let childKillCount = 0;
  let child;
  const runtime = createWebRuntime({
    HOST: "127.0.0.1",
    PORT: String(port),
    CHORDPILOT_DATA_ROOT: path.join(root, "data"),
    CHORDPILOT_YTDLP: "managed-yt-dlp"
  }, {
    spawnImpl() {
      child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {}, end() {} };
      child.kill = () => {
        childKillCount += 1;
        queueMicrotask(() => child.emit("close", 143));
        return true;
      };
      return child;
    }
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await runtime.start();
  const connection = openSse(`http://127.0.0.1:${port}/api/events`);
  await connection.connected;
  const childResult = runtime.services.downloadYoutubeAudio("https://youtu.be/managed-child").catch((error) => error);

  const lifecycle = [];
  const closeQueue = runtime.queue.close.bind(runtime.queue);
  runtime.queue.close = () => {
    lifecycle.push("queue");
    return closeQueue();
  };
  const closeServer = runtime.server.close.bind(runtime.server);
  runtime.server.close = (callback) => {
    lifecycle.push("server");
    return closeServer(callback);
  };

  const stopping = runtime.stop();
  assert.equal(runtime.stop(), stopping);
  await stopping;
  await connection.closed;
  const childError = await childResult;
  await runtime.stop();

  assert.deepEqual(lifecycle, ["queue", "server"]);
  assert.equal(childKillCount, 1);
  assert.equal(childError instanceof Error, true);
  assert.equal(runtime.queue.state().closing, true);
  assert.equal(runtime.server.listening, false);
});

test("shutdown escalates an uncooperative child from SIGTERM to SIGKILL", { timeout: 1_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-child-escalation-"));
  const signals = [];
  let markSpawned;
  const spawned = new Promise((resolve) => { markSpawned = resolve; });
  const runtime = createWebRuntime({
    CHORDPILOT_DATA_ROOT: path.join(root, "data"),
    CHORDPILOT_YTDLP: "uncooperative-yt-dlp"
  }, {
    childShutdownGraceMs: 10,
    childShutdownKillWaitMs: 10,
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {}, end() {} };
      child.kill = (signal) => {
        signals.push(signal);
        return true;
      };
      markSpawned();
      return child;
    }
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const childWork = runtime.queue.enqueue(
    "uncooperative-child",
    () => runtime.services.downloadYoutubeAudio("https://youtu.be/uncooperative-child")
  );
  await spawned;
  const stopping = runtime.stop();
  const [childResult, stopResult] = await Promise.allSettled([childWork, stopping]);

  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  assert.equal(childResult.status, "rejected");
  assert.equal(childResult.reason instanceof Error, true);
  assert.equal(stopResult.status, "fulfilled");
  assert.equal(runtime.stop(), stopping);
  assert.deepEqual(runtime.queue.state(), { active: 0, queued: 0, closing: true });
});

test("shutdown settles child work once when signalling throws synchronously", { timeout: 1_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-child-signal-error-"));
  const signals = [];
  let errorEvents = 0;
  let markSpawned;
  const spawned = new Promise((resolve) => { markSpawned = resolve; });
  const runtime = createWebRuntime({
    CHORDPILOT_DATA_ROOT: path.join(root, "data"),
    CHORDPILOT_YTDLP: "throwing-yt-dlp"
  }, {
    childShutdownGraceMs: 10,
    childShutdownKillWaitMs: 10,
    spawnImpl() {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write() {}, end() {} };
      const emit = child.emit.bind(child);
      child.emit = (event, ...args) => {
        if (event === "error") errorEvents += 1;
        return emit(event, ...args);
      };
      child.kill = (signal) => {
        signals.push(signal);
        throw new Error("kill failed synchronously");
      };
      markSpawned();
      return child;
    }
  });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const childWork = runtime.queue.enqueue(
    "throwing-child",
    () => runtime.services.downloadYoutubeAudio("https://youtu.be/throwing-child")
  );
  await spawned;
  const stopping = runtime.stop();
  const [childResult, stopResult] = await Promise.allSettled([childWork, stopping]);

  assert.deepEqual(signals, ["SIGTERM"]);
  assert.equal(errorEvents, 1);
  assert.equal(childResult.status, "rejected");
  assert.equal(childResult.reason instanceof Error, true);
  assert.equal(stopResult.status, "fulfilled");
  assert.deepEqual(runtime.queue.state(), { active: 0, queued: 0, closing: true });
  await runtime.queue.idle();
});

test("shutdown synchronizes with an in-flight start before it resolves", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-start-stop-"));
  const port = await unusedTcpPort();
  const runtime = createWebRuntime({
    HOST: "127.0.0.1",
    PORT: String(port),
    CHORDPILOT_DATA_ROOT: path.join(root, "data")
  });
  const listen = runtime.server.listen.bind(runtime.server);
  let releaseBind;
  runtime.server.listen = (...args) => {
    releaseBind = () => listen(...args);
    return runtime.server;
  };
  t.after(async () => {
    if (runtime.server.listening) {
      await new Promise((resolve) => runtime.server.close(resolve));
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  const starting = runtime.start();
  const stopping = runtime.stop();
  releaseBind();
  await Promise.all([starting, stopping]);

  assert.equal(runtime.server.listening, false);
});

test("shutdown cancels queued work and blocks delayed active work from spawning children", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-queued-shutdown-"));
  let spawnCount = 0;
  const runtime = createWebRuntime({
    CHORDPILOT_DATA_ROOT: path.join(root, "data"),
    CHORDPILOT_YTDLP: "managed-yt-dlp"
  }, {
    spawnImpl() {
      spawnCount += 1;
      return completedChild("");
    }
  });
  t.after(async () => {
    await runtime.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  let releaseActive;
  const activeGate = new Promise((resolve) => { releaseActive = resolve; });
  const active = runtime.queue.enqueue("active", async () => {
    await activeGate;
    return runtime.services.downloadYoutubeAudio("https://youtu.be/active-child");
  });
  await new Promise((resolve) => setImmediate(resolve));
  const pending = runtime.queue.enqueue(
    "pending",
    () => runtime.services.downloadYoutubeAudio("https://youtu.be/pending-child")
  );

  let stopResolved = false;
  const stopping = runtime.stop().then(() => { stopResolved = true; });
  await new Promise((resolve) => setImmediate(resolve));
  const resolvedBeforeActiveSettled = stopResolved;
  releaseActive();
  const [activeResult, pendingResult, stopResult] = await Promise.allSettled([active, pending, stopping]);

  assert.equal(resolvedBeforeActiveSettled, false);
  assert.equal(activeResult.status, "rejected");
  assert.equal(activeResult.reason.code, "SERVER_SHUTTING_DOWN");
  assert.equal(pendingResult.status, "rejected");
  assert.equal(pendingResult.reason.code, "SERVER_SHUTTING_DOWN");
  assert.equal(stopResult.status, "fulfilled");
  assert.equal(spawnCount, 0);
  assert.deepEqual(runtime.queue.state(), { active: 0, queued: 0, closing: true });
});

test('melody endpoint selects only a registered canonical lead on opt-in, and falls back after the lead disappears',async t=>{
  let runtime;const calls=[];
  runtime=await startTestServer(t,{services:{
    async prepareStems(){
      const vocals=path.join(runtime.root,'vocals-source.wav'),lead=path.join(runtime.root,'lead-source.wav');
      fs.writeFileSync(vocals,studyWav([220]));fs.writeFileSync(lead,studyWav([440]));
      return {ok:true,stems:[{name:'vocals',path:vocals}],extra_stems:[{name:'vocals_lead',path:lead},{name:'unrelated',path:lead}]};
    },
    async analyzeMelody(payload){calls.push(payload);return {ok:true,events:[]};}
  }});
  const song=await uploadFixture(runtime,'source.wav',studyWav([80]));
  const stems=await postJson(runtime,'/api/prepare-stems',{mediaId:song.id});
  assert.equal(stems.status,200);
  const lead=stems.body.stems.extra_stems[0],registered=runtime.storage.resolveMedia(lead.id).path;
  const old=await postJson(runtime,'/api/analyze-melody',{mediaId:song.id});
  assert.equal(old.status,200);assert.deepEqual(Object.keys(calls.at(-1).sourcePaths),['vocals']);
  const requested=await postJson(runtime,'/api/analyze-melody',{mediaId:song.id,melodySource:'vocals_lead',sourcePaths:{vocals_lead:'unregistered.wav'}});
  assert.equal(requested.status,200);assert.equal(calls.at(-1).melodySource,'vocals_lead');
  assert.equal(calls.at(-1).sourcePaths.vocals_lead,registered);assert.ok(calls.at(-1).sourcePaths.vocals);
  fs.unlinkSync(registered);
  const fallback=await postJson(runtime,'/api/analyze-melody',{mediaId:song.id,melodySource:'vocals_lead'});
  assert.equal(fallback.status,200);assert.deepEqual(Object.keys(calls.at(-1).sourcePaths),['vocals']);
});

test("web study refuses a saved take superseded by another analysis of the same song", async t => {
  let calls = 0;
  const runtime = await startTestServer(t, { services: {
    async analyzeRange() { calls++; return { chord: "C" }; }
  } });
  const song = await uploadFixture(runtime);
  const storage = runtime.storage;
  const sourcePath = storage.resolveMedia(song.id).path;
  const register = () => storage.registerExisting({ sourcePath, originalName: "bass.wav", kind: "stem" });
  const a = await register(), b = await register();
  const request = { mediaId: song.id, sources: ["bass"], start: .2, end: .8, expectedStemIds: { bass: a.id } };
  storage.associateStudyStems(song.id, [{ name: "bass", id: a.id }]);
  assert.equal((await postJson(runtime, "/api/analyze-range", request)).status, 200);
  storage.associateStudyStems(song.id, [{ name: "bass", id: b.id }]);
  const stale = await postJson(runtime, "/api/analyze-range", request);
  assert.equal(stale.status, 400);
  assert.match(stale.body.error.message, /changed/);
  assert.equal(calls, 1);
});

test("vocal and drum transcriptions reject takes replaced in another tab", async t => {
  const calls = [];
  const runtime = await startTestServer(t, { services: {
    async analyzeMelody(p) { calls.push(p); return {ok:true,events:[]}; },
    async analyzeDrums(p) { calls.push(p); return {ok:true,events:[]}; }
  } });
  const song = await uploadFixture(runtime);
  const storage = runtime.storage;
  const sourcePath = storage.resolveMedia(song.id).path;
  const register = name => storage.registerExisting({sourcePath,originalName:name+".wav",kind:"stem"});
  const [v1,v2,l1,l2,d1,d2] = await Promise.all(["v1","v2","l1","l2","d1","d2"].map(register));
  const setTakes = (v,l,d) => storage.associateStudyStems(song.id,
    [{name:"vocals",id:v.id},{name:"drums",id:d.id}],
    [{name:"vocals_lead",id:l.id}]);
  const requests = (v,l,d) => [
    ["melody",{mediaId:song.id,expectedStemIds:{vocals:v.id}}],
    ["melody",{mediaId:song.id,melodySource:"vocals_lead",expectedStemIds:{vocals:v.id,vocals_lead:l.id}}],
    ["drums",{mediaId:song.id,expectedStemIds:{drums:d.id}}]
  ];
  setTakes(v1,l1,d1);
  for (const [kind,p] of requests(v1,l1,d1))
    assert.equal((await postJson(runtime,"/api/analyze-"+kind,p)).status,200);
  setTakes(v2,l2,d2);
  for (const [kind,p] of requests(v1,l1,d1)) {
    const stale=await postJson(runtime,"/api/analyze-"+kind,p);
    assert.equal(stale.status,400,JSON.stringify(stale.body));
    assert.match(stale.body.error.message,/changed/);
  }
  assert.equal(calls.length,3);
  for (const [kind,p] of requests(v2,l2,d2))
    assert.equal((await postJson(runtime,"/api/analyze-"+kind,p)).status,200);
  assert.equal(calls.length,6);
  assert.equal(calls[4].sourcePaths.vocals_lead,storage.resolveMedia(l2.id).path);
  assert.equal(calls[5].sourcePaths.drums,storage.resolveMedia(d2.id).path);
});

test("queued transcriptions reject takes superseded while waiting in the work queue and preserve valid missing-lead fallback", async t => {
  const calls = [];
  const runtime = await startTestServer(t, { services: {
    async analyzeMelody(p) { calls.push(["melody", p]); return { ok: true, events: [] }; },
    async analyzeDrums(p) { calls.push(["drums", p]); return { ok: true, events: [] }; }
  } });
  const song = await uploadFixture(runtime);
  const storage = runtime.storage;
  const sourcePath = storage.resolveMedia(song.id).path;
  const register = name => storage.registerExisting({ sourcePath, originalName: name + ".wav", kind: "stem" });
  const [v1, v2, l1, d1, d2] = await Promise.all(["v1", "v2", "l1", "d1", "d2"].map(register));
  storage.associateStudyStems(song.id, [{ name: "vocals", id: v1.id }, { name: "drums", id: d1.id }], [{ name: "vocals_lead", id: l1.id }]);

  let releaseBlocker;
  const blockerGate = new Promise(resolve => { releaseBlocker = resolve; });
  const blocker = runtime.queue.enqueue("blocker", async () => {
    await blockerGate;
    storage.associateStudyStems(song.id, [{ name: "vocals", id: v2.id }, { name: "drums", id: d2.id }], []);
  });
  await new Promise(resolve => setImmediate(resolve));

  const queuedMelody = postJson(runtime, "/api/analyze-melody", { mediaId: song.id, expectedStemIds: { vocals: v1.id } });
  const queuedLead = postJson(runtime, "/api/analyze-melody", { mediaId: song.id, melodySource: "vocals_lead", expectedStemIds: { vocals: v1.id, vocals_lead: l1.id } });
  const queuedDrums = postJson(runtime, "/api/analyze-drums", { mediaId: song.id, expectedStemIds: { drums: d1.id } });
  await new Promise(resolve => setTimeout(resolve, 25));
  releaseBlocker();
  await blocker;

  for (const res of await Promise.all([queuedMelody, queuedLead, queuedDrums])) {
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.match(res.body.error.message, /changed/);
  }
  assert.equal(calls.length, 0);

  storage.associateStudyStems(song.id, [{ name: "vocals", id: v1.id }, { name: "drums", id: d1.id }], []);
  const removedLead = await postJson(runtime, "/api/analyze-melody", {
    mediaId: song.id, melodySource: "vocals_lead", expectedStemIds: { vocals: v1.id, vocals_lead: l1.id }
  });
  assert.equal(removedLead.status, 400);
  assert.match(removedLead.body.error.message, /changed/);
  assert.equal(calls.length, 0);

  storage.associateStudyStems(song.id, [{ name: "vocals", id: v1.id }, { name: "drums", id: d1.id }], [{ name: "vocals_lead", id: l1.id }]);
  fs.unlinkSync(storage.resolveMedia(l1.id).path);
  const validFallback = await postJson(runtime, "/api/analyze-melody", {
    mediaId: song.id, melodySource: "vocals_lead", expectedStemIds: { vocals: v1.id, vocals_lead: l1.id }
  });
  assert.equal(validFallback.status, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(Object.keys(calls[0][1].sourcePaths), ["vocals"]);
  assert.equal(calls[0][1].sourcePaths.vocals, storage.resolveMedia(v1.id).path);
});

test("web analysis uses the original display filename instead of its stored UUID stem",async t=>{
  const runtime=await startTestServer(t,{services:{async analyze({audioPath}){return {title:require('node:path').parse(audioPath).name,bars:[{chord:'C'}]};}}});
  const audio=await uploadFixture(runtime,"Friendly title.wav",studyWav([220]));
  const result=await postJson(runtime,"/api/analyze",{mediaId:audio.id,mode:"fast"});
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(result.body.chart.title,"Friendly title");
});

test('YouTube endpoint rejects non-YouTube or empty input before queueing a downloader', async t => {
  let calls=0;
  const runtime=await startTestServer(t,{services:{downloadYoutubeAudio:async()=>{calls++;throw Error('unexpected external download');}}});
  for(const [url,message] of [['','Paste a YouTube link first.'],['https://example.invalid/not-youtube','Only YouTube links are supported.'],['not a URL','Enter a valid YouTube link.']]){
    const response=await postJson(runtime,'/api/youtube',{url});
    assert.equal(response.status,400);
    assert.equal(response.body.error.message,message);
  }
  assert.equal(calls,0);
});

test('a cancelled YouTube setup returns null rather than an empty pseudo-audio object', async t => {
  const runtime=await startTestServer(t,{services:{downloadYoutubeAudio:async()=>null}});
  const response=await postJson(runtime,'/api/youtube',{url:'https://youtu.be/abc'});
  assert.equal(response.status,200);
  assert.deepEqual(response.body,{audio:null});
});

test('known missing optional models use fixed actionable messages without leaking backend paths',async t=>{
 const runtime=await startTestServer(t,{services:{
  async analyze(){throw Object.assign(new Error('secret /private/source.wav'),{code:'BEAT_THIS_UNAVAILABLE'})},
  async prepareStems(){throw Object.assign(new Error('secret /private/weights.ckpt'),{code:'DEMUCS_UNAVAILABLE'})}
 }});
 const audio=await uploadFixture(runtime);
 for(const [route,code,pattern] of [['/api/analyze','BEAT_THIS_UNAVAILABLE',/Beat This.*Onset tracking/i],['/api/prepare-stems','DEMUCS_UNAVAILABLE',/Demucs.*install/i]]){
  const r=await postJson(runtime,route,{mediaId:audio.id});
  assert.equal(r.status,422);assert.equal(r.body.error.code,code);assert.match(r.body.error.message,pattern);assert.doesNotMatch(JSON.stringify(r.body),/secret|\/private/);
 }
});

test("empty audio uploads and zero-byte stored sources fail before metadata, analysis or playback", async t => {
  let metadata=0, analyses=0;
  const runtime=await startTestServer(t,{services:{
    async buildAudioPayload(){metadata++;return {};},
    async analyze(){analyses++;return {bars:[]};}
  }});
  const form=new FormData();
  form.append("audio",new Blob([], {type:"audio/wav"}),"empty.wav");
  const response=await fetch(runtime.url+"/api/media/upload",{method:"POST",body:form});
  assert.equal(response.status,400,await response.text());
  assert.equal(metadata,0);
  const song=await uploadFixture(runtime,"restorable.wav",studyWav([220]));
  const original=runtime.storage.resolveMedia(song.id).path;
  const audio=fs.readFileSync(original);
  fs.truncateSync(original);
  assert.equal((await fetch(runtime.url+"/api/media/"+song.id)).status,404);
  assert.equal((await postJson(runtime,"/api/analyze",{mediaId:song.id})).status,404);
  assert.equal(analyses,0);
  fs.writeFileSync(original,audio);
  assert.equal((await postJson(runtime,"/api/analyze",{mediaId:song.id})).status,200);
  assert.equal(analyses,1);
});

test("queued media work does not call processing services after the registered source becomes unavailable", async t => {
  const calls=[];
  const services=Object.fromEntries(["processAudioPreview","prepareStems","analyzeStructure","analyze","exportAudioTrack","analyzeDrums","analyzeMelody","analyzeRange"].map(name=>[name,async()=>{calls.push(name);throw new Error("source should be checked before dispatch");}]));
  const runtime=await startTestServer(t,{services});
  const song=await uploadFixture(runtime,"queued.wav",studyWav([220]));
  const storage=runtime.storage;
  const file=storage.resolveMedia(song.id).path;
  const stems=await Promise.all(["vocals","drums"].map(async name=>({...await storage.registerExisting({sourcePath:file,originalName:name+".wav",kind:"stem"}),name})));
  storage.associateStudyStems(song.id,stems,[]);
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  const blocker=runtime.queue.enqueue("hold",()=>gate);
  const routes=[
    ["/api/preview",{}],["/api/prepare-stems",{}],["/api/analyze-structure",{grid:{duration:2,bars:[{start:0}]}}],
    ["/api/analyze",{}],["/api/exports/audio",{format:"wav"}],
    ["/api/analyze-drums",{}],["/api/analyze-melody",{}],["/api/analyze-range",{sources:["full_mix"],start:0,end:1}]
  ];
  const jobs=routes.map(([route,payload])=>postJson(runtime,route,{mediaId:song.id,...payload}));
  try {
    const deadline=Date.now()+3000;
    while(runtime.queue.state().queued < jobs.length && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,5));
    assert.equal(runtime.queue.state().queued,jobs.length);
    fs.truncateSync(file,0);
  } finally { release(); }
  await blocker;
  const results=await Promise.all(jobs);
  assert.deepEqual(calls,[]);
  assert.deepEqual(results.map(r=>[r.status,r.body.error.code]),routes.map(()=>[404,"MEDIA_NOT_FOUND"]));
});

test("analysis service errors preserve actionable 422 messages without local paths", async t => {
 const failure=async()=>{throw new Error('Decoder refused "/private/secret/song.wav", C:\\Users\\First Last\\Music\\secret song.wav: unsupported audio');};
 const runtime=await startTestServer(t,{services:{analyzeStructure:failure,analyzeRange:failure,analyzeDrums:failure,analyzeMelody:failure}});
 const song=await uploadFixture(runtime,"err.wav",studyWav([220]));
 const source=runtime.storage.resolveMedia(song.id).path;
 const stems=await Promise.all(["vocals","drums"].map(async name=>({...await runtime.storage.registerExisting({sourcePath:source,originalName:name+".wav",kind:"stem"}),name})));
 runtime.storage.associateStudyStems(song.id,stems,[]);
 for(const [route,body,code] of [
   ["structure",{grid:{duration:2,bars:[{start:0}]}},"STRUCTURE_ANALYSIS_FAILED"],
   ["range",{sources:["full_mix"],start:0,end:1},"STUDY_ANALYSIS_FAILED"],
   ["drums",{},"DRUM_ANALYSIS_FAILED"],["melody",{},"MELODY_ANALYSIS_FAILED"]
 ]){
  const res=await postJson(runtime,"/api/analyze-"+route,{mediaId:song.id,...body});
  assert.equal(res.status,422,JSON.stringify(res.body));
  assert.equal(res.body.error.code,code);assert.match(res.body.error.message,/unsupported audio/);
  assert.match(res.body.error.message,/\[path\]/);assert.doesNotMatch(res.body.error.message,/Last|Music|secret|song\.wav/);
 }
});

test("default disk-backed session import accepts a genuine desktop-size chart over 32 MiB", async t => {
  const runtime = await startTestServer(t);
  const notes = "N".repeat(35 * 1024 * 1024);
  const hash="a".repeat(64),model={source:"full mix",source_content_sha256:hash,model:"dettato"};
  const optional={analysis_engine:{rhythm_engine:"sheetsage2 estimated clock",sheetsage_clock:{model_end:2,recording_end:2.1}},
    tracks:[{...model,name:"electric bass",events:[{start:0,end:1,midi:36,velocity:80}]}],
    bass_transcription:{engine:"dettato",source:"full mix",source_content_sha256:hash},
    lyrics:{ok:true,engine:"moss-music-8b",source:"full mix",timing:"untimed",text:"Opaque reference",lines:[],source_content_sha256:hash}};
  const session = { app:"ChordPilot", version:1, chart:{title:"Large desktop session",duration:2.1,bars:[{start:0,chord:"F#m7",notes}],...optional},ui:{currentTime:13.25} };
  const response = await importSessionFixture(runtime, session);
  assert.equal(response.status, 200, `desktop-size import was rejected: ${response.status}`);
  const {id}=await response.json();
  const opened=await runtime.storage.openSession(id);
  assert.equal(opened.session.chart.bars[0].notes.length, notes.length);
  assert.equal(opened.session.chart.bars[0].notes, notes);
  for(const [field,value] of Object.entries(optional))assert.deepEqual(opened.session.chart[field],value,field);
  assert.equal(opened.session.ui.currentTime,13.25);
  assert.deepEqual(fs.readdirSync(path.join(runtime.root,"data","tmp")),[]);
});

test("large multipart chart export uses the same format and preserves musical evidence", async t => {
  let actual;
  const runtime=await startTestServer(t,{services:{async exportChart({chart,format,outputPath}){actual={chart,format};fs.writeFileSync(outputPath,JSON.stringify(chart));}}});
  const payload={format:"json",chart:{title:"Big chart",source_path:"C:\\private\\session.wav",bars:[{chord:"F#m7",evidence:{source:"other/accompaniment stem"},source:"private/audio.wav"}],debug:"x".repeat(11*1024*1024)}};
  assert.equal((await postJson(runtime,"/api/exports/chart",payload)).status,413);
  const form=new FormData();form.append("chart",new Blob([JSON.stringify(payload)],{type:"application/json"}),"chart.json");
  const reply=await fetch(runtime.url+"/api/exports/chart",{method:"POST",body:form});assert.equal(reply.status,200);
  const saved=await reply.json();assert.equal(saved.format,"json");
  assert.equal(actual.chart.debug.length,payload.chart.debug.length);assert.equal(actual.chart.bars[0].evidence.source,"other/accompaniment stem");
  assert.equal(actual.chart.source_path,undefined);assert.equal(actual.chart.bars[0].source,undefined);
  const download=await(await fetch(runtime.url+saved.downloadUrl)).json();assert.deepEqual(download,actual.chart);
  assert.deepEqual(fs.readdirSync(path.join(runtime.root,"data","tmp")),[]);
});

test("session and chart uploads accept the exact configured byte limit", async t => {
  const runtime = await startTestServer(t, {
    sessionUploadLimitBytes: 1024,
    services: { async exportChart({ outputPath }) { fs.writeFileSync(outputPath, "chart"); } }
  });
  const chart = { title: "F#m", bars: [] };
  for (const [route, field, data] of [
    ["/api/sessions/import", "session", { app: "ChordPilot", version: 1, chart }],
    ["/api/exports/chart", "chart", { chart, format: "txt" }]
  ]) {
    for (const [size, status] of [[1024, 200], [1025, 413]]) {
      const form = new FormData();
      form.append(field, new Blob([JSON.stringify(data).padEnd(size)]), field + ".json");
      const response = await fetch(runtime.url + route, { method: "POST", body: form });
      assert.equal(response.status, status, field + " " + size);
      await response.text();
      assert.deepEqual(fs.readdirSync(path.join(runtime.root, "data", "tmp")), []);
    }
  }
});

test("malformed or oversized multipart chart upload never starts export and cleans temporary files", async t => {
  let calls=0;const runtime=await startTestServer(t,{sessionUploadLimitBytes:1024,services:{async exportChart(){calls++;}}});
  for(const [content,expected] of [["{",400],["x".repeat(1025),413]]){
    const form=new FormData();form.append("chart",new Blob([content]),"chart.json");
    const r=await fetch(runtime.url+"/api/exports/chart",{method:"POST",body:form});assert.equal(r.status,expected);
    assert.deepEqual(fs.readdirSync(path.join(runtime.root,"data","tmp")),[]);
  }
  assert.equal(calls,0);
});

test("web chart and session filenames retain Unicode, meaningful dots, sharps and safe separators", async t => {
  const runtime=await startTestServer(t,{services:{async exportChart({outputPath}){fs.writeFileSync(outputPath,"export");}}});
  const title="我是愤怒 2.0 F#m / Live";
  const chart=await postJson(runtime,"/api/exports/chart",{chart:{title,bars:[]},format:"txt"});
  assert.equal(chart.status,200);
  assert.equal(chart.body.filename,"我是愤怒 2.0 F#m - Live.txt");
  const stored=await postJson(runtime,"/api/sessions",{app:"ChordPilot",version:1,chart:{title,bars:[]}});
  assert.equal(stored.body.filename,"我是愤怒 2.0 F#m - Live.chordpilot-session.json");
  const download=await fetch(runtime.url+stored.body.downloadUrl);
  assert.match(download.headers.get("content-disposition"),/filename\*=UTF-8''/i);
  assert.ok(download.headers.get("content-disposition").includes(encodeURIComponent("我是愤怒")));
});

test("failed web audio preview is actionable, not mistaken for a missing source", async t => {
  const runtime=await startTestServer(t,{services:{
    async processAudioPreview() {throw Error('Corrupt input packet at "/private/secrets/original.mp3"');}
  }});
  const audio=await uploadFixture(runtime,"damaged.wav",studyWav([220]));
  const source=runtime.storage.resolveMedia(audio.id).path;
  const before=fs.readFileSync(source);
  const response=await postJson(runtime,"/api/preview",{mediaId:audio.id,tempoRate:1.2});
  assert.equal(response.status,422);
  assert.equal(response.body.error.code,"AUDIO_PREVIEW_FAILED");
  assert.match(response.body.error.message,/could not render.*preview/i);
  assert.doesNotMatch(JSON.stringify(response.body),/private\/secrets|original\.mp3/);
  assert.equal(response.body.preview,undefined);
  assert.deepEqual(fs.readFileSync(source),before);
  const missing=await postJson(runtime,"/api/preview",{mediaId:"00000000-0000-4000-8000-000000000000"});
  assert.equal(missing.status,404);assert.equal(missing.body.error.code,"MEDIA_NOT_FOUND");
});

test("preview requests relinking if the source disappears during decoding", async t => {
  const runtime = await startTestServer(t, { services: {
    async processAudioPreview({ audioPath }) {
      fs.unlinkSync(audioPath);
      throw new Error("no longer available");
    }
  } });
  const audio = await uploadFixture(runtime, "removed.wav", studyWav([220]));
  const response = await postJson(runtime, "/api/preview", { mediaId: audio.id });
  assert.equal(response.status, 404);
  assert.equal(response.body.error.code, "MEDIA_NOT_FOUND");
});

test("explicit relink of a saved missing-source session authorizes only its registered stems for the new recording", async t => {
  const calls=[];
  const runtime=await startTestServer(t,{services:{async analyzeRange(payload){calls.push(payload);return {chord:"C"};}}});
  const old=await uploadFixture(runtime,"old.wav",studyWav([220]));
  const replacement=await uploadFixture(runtime,"new.wav",studyWav([220]));
  const tonePath=path.join(runtime.root,"bass-fixture.wav");fs.writeFileSync(tonePath,studyWav([110]));
  const bass=await runtime.storage.registerExisting({sourcePath:tonePath,originalName:"bass.wav",kind:"stem"});
  const older=await runtime.storage.saveSession({app:"ChordPilot",version:1,audio:old,chart:{bars:[{start:0,chord:"C"}],stems:{ok:true,stems:[{name:"bass",id:bass.id}]} }});
  fs.unlinkSync(runtime.storage.resolveMedia(old.id).path);
  const request={mediaId:replacement.id,sources:["bass"],expectedStemIds:{bass:bass.id},start:.1,end:.5};
  assert.notEqual((await postJson(runtime,"/api/analyze-range",request)).status,200);
  const linked=await postJson(runtime,`/api/sessions/${older.id}/relink-stems`,{mediaId:replacement.id,stems:[{name:"bass",path:"attacker.wav"}]});
  assert.equal(linked.status,200,JSON.stringify(linked.body));
  const result=await postJson(runtime,"/api/analyze-range",request);
  assert.equal(result.status,200,JSON.stringify(result.body));
  assert.equal(calls.length,1);
  assert.equal(calls[0].sourcePaths.bass,runtime.storage.resolveMedia(bass.id).path);
  assert.equal((await runtime.storage.openSession(older.id)).session.audio.exists,false,"saved original session remains unchanged");

  const other=await uploadFixture(runtime,"other.wav",studyWav([330]));
  const otherPath=path.join(runtime.root,"other-bass.wav");fs.writeFileSync(otherPath,studyWav([165]));
  const newBass=await runtime.storage.registerExisting({sourcePath:otherPath,originalName:"other-bass.wav",kind:"stem"});
  runtime.storage.associateStudyStems(other.id,[{name:"bass",id:newBass.id}]);
  const collision=await postJson(runtime,`/api/sessions/${older.id}/relink-stems`,{mediaId:other.id});
  assert.equal(collision.status,409,"do not overwrite another take");
  assert.equal(collision.body.error.code,"STEM_TAKE_EXISTS");
  assert.equal(runtime.storage.resolveStudySources(other.id,["bass"]).bass,runtime.storage.resolveMedia(newBass.id).path);
  const existing=await runtime.storage.saveSession({app:"ChordPilot",version:1,audio:other,chart:{stems:{ok:true,stems:[{name:"bass",id:newBass.id}]}}});
  const fresh=await uploadFixture(runtime,"fresh.wav",studyWav([440]));
  assert.notEqual((await postJson(runtime,`/api/sessions/${existing.id}/relink-stems`,{mediaId:fresh.id})).status,200,"only missing-source session may relink");
});

test('JSON chart export rejects malformed chart shapes before queueing a backend job',async t=>{
 let calls=0;
 const runtime=await startTestServer(t,{services:{async exportChart({outputPath}){calls++;fs.writeFileSync(outputPath,'bad chart');}}});
 for(const chart of [null,[],false,123,'chart']){
   const result=await postJson(runtime,'/api/exports/chart',{format:'txt',chart});
   assert.equal(result.status,400,JSON.stringify(chart));
 }
 assert.equal((await postJson(runtime,'/api/exports/chart',{format:'txt'})).status,400);
 assert.equal(calls,0);
});

test('audio upload accepts the exact configured byte limit but rejects one byte beyond it',async t=>{
 const runtime=await startTestServer(t,{uploadLimitBytes:4});
 for(const [size,status] of [[4,200],[5,413]]){
  const form=new FormData();form.append('audio',new Blob(['x'.repeat(size)]),'audio.wav');
  const result=await fetch(runtime.url+'/api/media/upload',{method:'POST',body:form});
  assert.equal(result.status,status);await result.text();
  assert.deepEqual(fs.readdirSync(path.join(runtime.root,'data','tmp')),[]);
 }
});
test('media range beyond EOF returns 416 with actual content length, not an internal error',async t=>{
 const runtime=await startTestServer(t);
 const song=await uploadFixture(runtime,'qa.wav','RIFF');
 const url=runtime.url+'/api/media/'+song.id;
 const head=await fetch(url,{method:'HEAD'});assert.equal(head.status,200);assert.equal(head.headers.get('content-length'),'4');assert.equal(await head.text(),'');
 const suffix=await fetch(url,{headers:{Range:'bytes=-2'}});assert.equal(suffix.status,206);assert.equal(await suffix.text(),'FF');
 const bad=await fetch(url,{headers:{Range:'bytes=4-9'}});
 assert.equal(bad.status,416);assert.equal(bad.headers.get('content-range'),'bytes */4');
 assert.equal((await bad.json()).error.code,'UNSATISFIABLE_MEDIA_RANGE');
});
test('audio upload rejects unexpected multipart fields without committing media',async t=>{
 let metadata=0;const runtime=await startTestServer(t,{services:{async buildAudioPayload(){metadata++;return {};}}});
 const form=new FormData();form.append('audio',new Blob(['RIFF']),'song.wav');form.append('extra','not an audio field');
 const result=await fetch(runtime.url+'/api/media/upload',{method:'POST',body:form});
 assert.equal(result.status,400);assert.equal(metadata,0);
 assert.deepEqual(fs.readdirSync(path.join(runtime.root,'data','tmp')),[]);
});
test('server relink rejects a mismatched source fingerprint before associating saved stems',async t=>{
 const runtime=await startTestServer(t);
 const source=await uploadFixture(runtime,'source.wav','original');
 const replacement=await uploadFixture(runtime,'replacement.wav','different');
 const temp=runtime.storage.createTempPath('.wav.part');fs.writeFileSync(temp,'bass');
 const bass=await runtime.storage.commitMedia({tempPath:temp,originalName:'bass.wav',kind:'stem'});
 const hash=require('node:crypto').createHash('sha256').update('original').digest('hex');
 const saved=await runtime.storage.saveSession({app:'ChordPilot',version:1,audio:source,
   chart:{structure:{analysis:{source_hash:hash}},stems:{ok:true,stems:[{name:'bass',id:bass.id}]}}});
 fs.unlinkSync(runtime.storage.resolveMedia(source.id).path);
 const response=await postJson(runtime,'/api/sessions/'+saved.id+'/relink-stems',{mediaId:replacement.id});
 assert.equal(response.status,400);assert.match(response.body.error.message,/does not match/i);
 assert.throws(()=>runtime.storage.resolveStudySources(replacement.id,['bass']),/unavailable/i);
});
test('aborting a partial multipart upload leaves no temp files or server exports',async t=>{
 let calls=0;const runtime=await startTestServer(t,{services:{async buildAudioPayload(){calls++;return{};},async exportChart(){calls++;}}});
 const dir=path.join(runtime.root,'data','tmp');
 for(const [route,field,name] of [['/api/media/upload','audio','audio.wav'],['/api/sessions/import','session','session.json'],['/api/exports/chart','chart','chart.json']]){
  const boundary='cp76-cancel-boundary';
  const prefix=Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
  const req=http.request(runtime.url+route,{method:'POST',headers:{'Content-Type':'multipart/form-data; boundary='+boundary,'Content-Length':prefix.length+512*1024}});
  const ended=new Promise(resolve=>{req.on('error',resolve);req.on('close',resolve);});
  req.write(prefix);req.write(Buffer.alloc(64*1024,65));
  for(let tries=0;tries<40&&!fs.readdirSync(dir).length;tries++)await new Promise(r=>setTimeout(r,5));
  req.destroy();await ended;
  for(let tries=0;tries<60&&fs.readdirSync(dir).length;tries++)await new Promise(r=>setTimeout(r,5));
  assert.deepEqual(fs.readdirSync(dir),[],route);
 }
 assert.equal(calls,0);assert.equal(runtime.storage.listSessions().length,0);
});

test("malformed chart bars are rejected rather than saved as an unreadable web session",async t=>{
 const runtime=await startTestServer(t);
 for(const bars of [[null],['bad'],{},42]){
  const response=await postJson(runtime,'/api/sessions',{app:'ChordPilot',version:1,chart:{bars}});
  assert.equal(response.status,400,JSON.stringify(response.body));
  assert.equal(response.body.error.code,'INVALID_SESSION');
 }
 assert.equal(runtime.storage.listSessions().length,0);
});

test("one corrupt stored session does not hide healthy sessions and is still retained",async t=>{
 const runtime=await startTestServer(t);
 const good=await runtime.storage.saveSession({app:'ChordPilot',version:1,chart:{title:'Good',bars:[]}});
 const bad=await runtime.storage.saveSession({app:'ChordPilot',version:1,chart:{title:'Bad',bars:[]}});
 const badFile=path.join(runtime.root,'data','sessions',bad.id+'.json');
 const corrupt=JSON.stringify({id:bad.id,createdAt:bad.createdAt,session:{app:'ChordPilot',version:1,chart:{bars:[null]}}});
 fs.writeFileSync(badFile,corrupt);
 const response=await fetch(runtime.url+'/api/sessions');
 assert.equal(response.status,200);
 const {sessions}=await response.json();
 assert.equal(sessions.find(x=>x.id===good.id).title,'Good');
 assert.equal(sessions.find(x=>x.id===bad.id).title,'Unreadable saved session');
 assert.notEqual((await fetch(runtime.url+'/api/sessions/'+bad.id)).status,200);
 assert.equal(fs.readFileSync(badFile,'utf8'),corrupt);
});

test("web save, cold reopen and portable download preserve musician song notes",async t=>{
 const runtime=await startTestServer(t),audio=await uploadFixture(runtime,'track.wav',studyWav([220]));
 const saved=await runtime.storage.saveSession({app:'ChordPilot',version:1,audio:{...audio,comment:'Play the bridge softly\nWatch the pickup.'},chart:{bars:[]}});
 const reopened=await runtime.storage.openSession(saved.id);
 assert.equal(reopened.session.audio.comment,'Play the bridge softly\nWatch the pickup.');
 const portable=runtime.storage.portableSession(saved.id);
 assert.equal(portable.audio.comment,'Play the bridge softly\nWatch the pickup.');
});

test('metadata lookup returns approved MusicBrainz cover without exposing local paths', async t=>{
 const coverUrl='https://coverartarchive.org/release/12345678-1234-1234-1234-123456789abc/front-250';
 let result={title:'Song',metadataSource:'MusicBrainz',coverUrl,coverPath:'/private/cover.jpg'};
 const runtime=await startTestServer(t,{services:{async lookupAudioMetadata(){return result;}}});
 const audio=await uploadFixture(runtime);
 const lookup=()=>postJson(runtime,'/api/metadata',{audio:{id:audio.id}});
 assert.equal((await lookup()).body.metadata.coverUrl,coverUrl);
 assert.equal((await lookup()).body.metadata.coverPath,undefined);
 result={...result, coverUrl:'https://coverartarchive.org.evil.test/release/12345678-1234-1234-1234-123456789abc/front-250'};
 assert.equal((await lookup()).body.metadata.coverUrl,undefined);
});

test("verify-only relink checks recording bytes without attaching old saved stems", async t=>{
 const runtime=await startTestServer(t);
 const old=await uploadFixture(runtime,"old.wav",studyWav([220]));
 const target=await uploadFixture(runtime,"new.wav",studyWav([220]));
 const bassPath=path.join(runtime.root,"saved-bass.wav");
 fs.writeFileSync(bassPath,studyWav([110]));
 const bass=await runtime.storage.registerExisting({sourcePath:bassPath,originalName:"bass.wav",kind:"stem"});
 const hash=require("node:crypto").createHash("sha256").update(fs.readFileSync(runtime.storage.resolveMedia(old.id).path)).digest("hex");
 const saved=await runtime.storage.saveSession({app:"ChordPilot",version:1,audio:{...old,content_sha256:hash},chart:{stems:{ok:true,stems:[{name:"bass",id:bass.id}]}}});
 fs.unlinkSync(runtime.storage.resolveMedia(old.id).path);
 const linked=await postJson(runtime,`/api/sessions/${saved.id}/relink-stems`,{mediaId:target.id,verifyOnly:true});
 assert.equal(linked.status,200,JSON.stringify(linked.body));
 assert.throws(()=>runtime.storage.resolveStudySources(target.id,["bass"]),/unavailable/);
 fs.writeFileSync(runtime.storage.resolveMedia(target.id).path,studyWav([440]));
 const changed=await postJson(runtime,`/api/sessions/${saved.id}/relink-stems`,{mediaId:target.id,verifyOnly:true});
 assert.notEqual(changed.status,200,JSON.stringify(changed.body));
});

test("a disconnected upload during metadata verification leaves no unpublished source record",async t=>{
 let finish,notify;const started=new Promise(resolve=>notify=resolve);
 const runtime=await startTestServer(t,{services:{buildAudioPayload:()=>new Promise(resolve=>{finish=resolve;notify();})}});
 const boundary="cp81-finished-upload";
 const body=Buffer.from("--"+boundary+"\r\nContent-Disposition: form-data; name=\"audio\"; filename=\"source.wav\"\r\nContent-Type: audio/wav\r\n\r\nRIFFdata\r\n--"+boundary+"--\r\n");
 const req=http.request(runtime.url+"/api/media/upload",{method:"POST",headers:{"Content-Type":"multipart/form-data; boundary="+boundary,"Content-Length":body.length}});
 const ended=new Promise(resolve=>{req.on("error",resolve);req.on("close",resolve);});
 req.end(body);await started;
 const dir=path.join(runtime.root,"data","media");
 assert.equal(fs.readdirSync(dir).length,2);
 req.destroy();await ended;
 await new Promise(resolve=>setTimeout(resolve,30));
 finish({});
 for(let i=0;i<40 && fs.readdirSync(dir).length;i++)await new Promise(resolve=>setTimeout(resolve,10));
 assert.deepEqual(fs.readdirSync(dir),[]);
 assert.deepEqual(fs.readdirSync(path.join(runtime.root,"data","tmp")),[]);
});

test("failed audio identity verification does not leak an unpublished upload",async t=>{
 const runtime=await startTestServer(t,{services:{async buildAudioPayload(){throw Error("recording changed while hashing");}}});
 const form=new FormData();form.append("audio",new Blob(["RIFFdata"]),"failed.wav");
 const result=await fetch(runtime.url+"/api/media/upload",{method:"POST",body:form});
 assert.notEqual(result.status,200);
 assert.deepEqual(fs.readdirSync(path.join(runtime.root,"data","media")),[]);
});

test("web session save and import reject a non-array beat grid without storing a broken chart",async t=>{
 const runtime=await startTestServer(t);
 const session={app:"ChordPilot",version:1,chart:{bars:[{start:0,chord:"C"}],beat_times:5}};
 const save=await postJson(runtime,"/api/sessions",session);
 assert.equal(save.status,400);
 const form=new FormData();form.append("session",new Blob([JSON.stringify(session)]),"broken.json");
 const imported=await fetch(runtime.url+"/api/sessions/import",{method:"POST",body:form});
 assert.equal(imported.status,400);
 assert.equal(runtime.storage.listSessions().length,0);
 const valid=await postJson(runtime,"/api/sessions",{...session,chart:{...session.chart,beat_times:null}});
 assert.equal(valid.status,200);
});

test("range API forwards the recording fingerprint to the real service boundary",async t=>{
 let request;const runtime=await startTestServer(t,{services:{async analyzeRange(p){request=p;return {chord:"C"};}}});
 const source=await uploadFixture(runtime,"source.wav",studyWav([220]));
 const r=await postJson(runtime,"/api/analyze-range",{mediaId:source.id,sources:["full_mix"],start:0,end:.5,expectedSourceHash:"a".repeat(64)});
 assert.equal(r.status,200);assert.equal(request.expectedSourceHash,"a".repeat(64));
});

test("preview API forwards source fingerprint and preserves actionable mismatch instead of generic encoder failure",async t=>{
 let request;
 const runtime=await startTestServer(t,{services:{async processAudioPreview(p){request=p;throw Object.assign(Error("private path"),{code:"SOURCE_UNVERIFIED"});}}});
 const source=await uploadFixture(runtime,"source.wav",studyWav([220]));
 const r=await postJson(runtime,"/api/preview",{mediaId:source.id,expectedSourceHash:"a".repeat(64)});
 assert.equal(request.expectedSourceHash,"a".repeat(64));assert.equal(r.status,409);
 const body=r.body;assert.match(JSON.stringify(body),/SOURCE_UNVERIFIED/);assert.doesNotMatch(JSON.stringify(body),/private path/);
});

test("study API distinguishes a changed source from detector failure",async t=>{
 const runtime=await startTestServer(t,{services:{async analyzeRange(){throw Object.assign(Error("private path"),{code:"SOURCE_UNVERIFIED"});}}});
 const source=await uploadFixture(runtime,"source.wav",studyWav([220]));
 const r=await postJson(runtime,"/api/analyze-range",{mediaId:source.id,sources:["full_mix"],start:0,end:.5,expectedSourceHash:"a".repeat(64)});
 assert.equal(r.status,409);assert.match(JSON.stringify(r.body),/SOURCE_UNVERIFIED/);assert.doesNotMatch(JSON.stringify(r.body),/private path/);
});

test("every source-dependent web analysis carries the fingerprint and returns a safe mismatch",async t=>{
 const seen=[];
 const services=Object.fromEntries(["analyze","prepareStems","analyzeStructure","analyzeDrums","analyzeMelody"].map(name=>[name,async p=>{seen.push([name,p.expectedSourceHash]);throw Object.assign(Error("private local path"),{code:"SOURCE_UNVERIFIED"});}]));
 const runtime=await startTestServer(t,{services});
 const source=await uploadFixture(runtime,"source.wav",studyWav([220]));
 const sourcePath=runtime.storage.resolveMedia(source.id).path;
 const drums=await runtime.storage.registerExisting({sourcePath,originalName:"drums.wav",kind:"stem"});
 const vocals=await runtime.storage.registerExisting({sourcePath,originalName:"vocals.wav",kind:"stem"});
 runtime.storage.associateStudyStems(source.id,[{name:"drums",id:drums.id},{name:"vocals",id:vocals.id}]);
 const expectedSourceHash="a".repeat(64);
 for(const route of ["analyze","prepare-stems","analyze-structure","analyze-drums","analyze-melody"]){
  const r=await postJson(runtime,"/api/"+route,{mediaId:source.id,expectedSourceHash,grid:{duration:2,bars:[{start:0}]}});
  assert.equal(r.status,409,route);assert.match(JSON.stringify(r.body),/SOURCE_UNVERIFIED/);assert.doesNotMatch(JSON.stringify(r.body),/private local path/);
 }
 assert.deepEqual(seen,["analyze","prepareStems","analyzeStructure","analyzeDrums","analyzeMelody"].map(x=>[x,expectedSourceHash]));
});

test("web audio export propagates original fingerprint and reports mismatch rather than exposing decoder paths",async t=>{
 let request;
 const runtime=await startTestServer(t,{services:{async exportAudioTrack(p){request=p;throw Object.assign(Error("private path"),{code:"SOURCE_UNVERIFIED"});}}});
 const source=await uploadFixture(runtime,"source.wav",studyWav([220]));
 const r=await postJson(runtime,"/api/exports/audio",{mediaId:source.id,format:"wav",expectedSourceHash:"a".repeat(64)});
 assert.equal(request.expectedSourceHash,"a".repeat(64));assert.equal(r.status,409);assert.match(JSON.stringify(r.body),/SOURCE_UNVERIFIED/);assert.doesNotMatch(JSON.stringify(r.body),/private path/);
});

test("stemless verify-only relink accepts a matching upload after original bytes recover without attaching stems",async t=>{
 const runtime=await startTestServer(t);
 const originalBytes=studyWav([220]);
 const old=await uploadFixture(runtime,"old.wav",originalBytes);
 const target=await uploadFixture(runtime,"new.wav",originalBytes);
 const different=await uploadFixture(runtime,"different.wav",studyWav([440]));
 const storage=runtime.storage,oldPath=storage.resolveMedia(old.id).path;
 const content_sha256=require("node:crypto").createHash("sha256").update(originalBytes).digest("hex");
 const saved=await storage.saveSession({app:"ChordPilot",version:1,audio:{...old,content_sha256},chart:{bars:[{start:0,chord:"C"}]}});
 fs.writeFileSync(oldPath,studyWav([440]));
 const reopened=await fetch(runtime.url+"/api/sessions/"+saved.id).then(r=>r.json());
 assert.equal(reopened.session.audio.exists,false);
 fs.writeFileSync(oldPath,originalBytes);
 const route="/api/sessions/"+saved.id+"/relink-stems";
 assert.equal((await postJson(runtime,route,{mediaId:target.id,verifyOnly:true})).status,200);
 assert.notEqual((await postJson(runtime,route,{mediaId:different.id,verifyOnly:true})).status,200);
 assert.notEqual((await postJson(runtime,route,{mediaId:target.id})).status,200);
 assert.throws(()=>storage.resolveStudySources(target.id,["bass"]),/unavailable/);
});

for(const route of ["/api/exports/chart","/api/exports/audio","/api/preview"])test("disconnected "+route+" does not retain unpublished generated media",async t=>{
 let release,notify;
 const gated=(path, result)=>new Promise(resolve=>{release=()=>{fs.writeFileSync(path,"generated bytes");resolve(result);};notify();});
 const runtime=await startTestServer(t,{services:{
  exportChart:({outputPath})=>gated(outputPath,{ok:true}),
  exportAudioTrack:({outputPath})=>gated(outputPath,{ok:true}),
  processAudioPreview:()=>{const generated=path.join(runtime.root,"disposable-preview.wav");return gated(generated,{path:generated,tempoRate:1});}
 }});
 const source=await uploadFixture(runtime,"source.wav",studyWav([220]));
 const dir=path.join(runtime.root,"data","generated");
 const input=fs.readFileSync(runtime.storage.resolveMedia(source.id).path);
 // Preexisting published generated item must survive.
 const priorPath=path.join(runtime.root,"prior.wav");fs.writeFileSync(priorPath,"prior");
 const prior=await runtime.storage.registerExisting({sourcePath:priorPath,kind:"export",originalName:"prior.wav"});
 const priorEntries=fs.readdirSync(dir).sort();
 const payload=route.endsWith("/chart")?{format:"txt",chart:{title:"test",bars:[]}}:route.endsWith("/audio")?{format:"wav",mediaId:source.id}:{mediaId:source.id,semitones:2};
 {
  const body=Buffer.from(JSON.stringify(payload)),started=new Promise(resolve=>notify=resolve);
  const req=http.request(runtime.url+route,{method:"POST",headers:{"Content-Type":"application/json","Content-Length":body.length}});
  const ended=new Promise(resolve=>{req.on("error",resolve);req.on("close",resolve);});
  req.end(body);await started;req.destroy();await ended;
  await new Promise(resolve=>setTimeout(resolve,30));release();
  for(let i=0;i<50 && runtime.queue.state().active;i++)await new Promise(resolve=>setTimeout(resolve,10));
  await new Promise(resolve=>setTimeout(resolve,30));assert.deepEqual(fs.readdirSync(dir).sort(),priorEntries,route);
  assert.equal(fs.existsSync(path.join(runtime.root,"disposable-preview.wav")),false);
 }
 assert.deepEqual(fs.readFileSync(runtime.storage.resolveMedia(source.id).path),input);
 assert.ok(runtime.storage.resolveMedia(prior.id));
});

test("disconnect after export or preview registration rolls back only the new unpublished receipt",async t=>{
 const runtime=await startTestServer(t,{services:{
  async exportChart({outputPath}){fs.writeFileSync(outputPath,"chart data");return {ok:true};},
  async processAudioPreview(){const generated=path.join(runtime.root,"preview.wav");fs.writeFileSync(generated,"preview data");return {path:generated};}
 }});
 const source=await uploadFixture(runtime,"source.wav",studyWav([220]));
 const dir=path.join(runtime.root,"data","generated");
 for(const [route,method,payload] of [["/api/exports/chart","registerExisting",{format:"txt",chart:{title:"test",bars:[]}}],["/api/preview","normalizeMedia",{mediaId:source.id}]]){
  const original=runtime.storage[method];let release,notify;
  const ready=new Promise(resolve=>notify=resolve);
  runtime.storage[method]=async(...args)=>{const result=await original(...args);await new Promise(resolve=>{release=resolve;notify();});return result;};
  const body=Buffer.from(JSON.stringify(payload));
  const req=http.request(runtime.url+route,{method:"POST",headers:{"Content-Type":"application/json","Content-Length":body.length}});
  const ended=new Promise(resolve=>{req.on("error",resolve);req.on("close",resolve);});
  req.end(body);await ready;
  assert.equal(fs.readdirSync(dir).length,2);
  req.destroy();await ended;await new Promise(resolve=>setTimeout(resolve,30));release();
  for(let i=0;i<40 && fs.readdirSync(dir).length;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.deepEqual(fs.readdirSync(dir),[]);
  runtime.storage[method]=original;
 }
 assert.ok(runtime.storage.resolveMedia(source.id));
});

for (const route of ['/api/prepare-stems','/api/analyze']) test('cancelled ' + route + ' cannot replace another tab’s usable take', async t => {
  let runtime, release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const prepare = async () => {
    await new Promise(resolve => { release = resolve; entered(); });
    return {ok:true,stems:[{name:'bass',path:path.join(runtime.root,'new.wav')}]};
  };
  runtime = await startTestServer(t, {services:{prepareStems:prepare,async analyze(){return {bars:[],stems:await prepare()};}}});
  const song = await uploadFixture(runtime,'original.wav','original-recording-bytes');
  const oldPath = path.join(runtime.root,'old.wav');
  fs.writeFileSync(oldPath,'prior-take-bytes');
  fs.writeFileSync(path.join(runtime.root,'new.wav'),'new-take-bytes');
  const prior = await runtime.storage.registerExisting({sourcePath:oldPath,kind:'stem',originalName:'bass.wav'});
  runtime.storage.associateStudyStems(song.id,[{name:'bass',id:prior.id}]);
  const request = http.request(runtime.url+route,{method:'POST',headers:{'Content-Type':'application/json'}});
  const disconnected = new Promise(resolve=>{request.on('error',resolve);request.on('close',resolve);});
  request.end(JSON.stringify({mediaId:song.id}));
  await started;
  request.destroy();await disconnected;
  await new Promise(resolve=>setTimeout(resolve,30));
  release();await runtime.queue.idle();
  const paths = runtime.storage.resolveStudySources(song.id,['bass'],{bass:prior.id});
  assert.equal(fs.readFileSync(paths.bass,'utf8'),'prior-take-bytes');
  assert.equal(fs.readFileSync(runtime.storage.resolveMedia(song.id).path,'utf8'),'original-recording-bytes');
});

test('cancelled normalization retains old and reused stem receipts, discards only new copies', async t => {
  let runtime;
  const old = {};
  runtime = await startTestServer(t,{services:{async prepareStems(){
    return {ok:true,stems:[{name:'bass',path:path.join(runtime.root,'new.wav')},{name:'drums',id:old.drums.id}]};
  }}});
  const song = await uploadFixture(runtime,'original.wav','original');
  for(const name of ['bass','drums']){
    const sourcePath=path.join(runtime.root,name+'.wav');fs.writeFileSync(sourcePath,'old-'+name);
    old[name]=await runtime.storage.registerExisting({sourcePath,kind:'stem',originalName:name+'.wav'});
  }
  fs.writeFileSync(path.join(runtime.root,'new.wav'),'new-bass');
  runtime.storage.associateStudyStems(song.id,Object.entries(old).map(([name,v])=>({name,id:v.id})));
  const before=runtime.storage.summary();
  const normalize=runtime.storage.normalizeChart;
  let ready,release;
  const started=new Promise(resolve=>ready=resolve);
  runtime.storage.normalizeChart=async(...args)=>{
    const chart=await normalize(...args);
    await new Promise(resolve=>{release=resolve;ready();});
    return chart;
  };
  const req=http.request(runtime.url+'/api/prepare-stems',{method:'POST',headers:{'Content-Type':'application/json'}});
  const ended=new Promise(resolve=>{req.on('error',resolve);req.on('close',resolve);});
  req.end(JSON.stringify({mediaId:song.id}));await started;req.destroy();await ended;
  await new Promise(resolve=>setTimeout(resolve,30));release();await runtime.queue.idle();
  assert.deepEqual(runtime.storage.resolveStudySources(song.id,['bass','drums'],{bass:old.bass.id,drums:old.drums.id}),
    {bass:runtime.storage.resolveMedia(old.bass.id).path,drums:runtime.storage.resolveMedia(old.drums.id).path});
  assert.deepEqual(runtime.storage.summary(),before);
  assert.equal(fs.readFileSync(path.join(runtime.root,'new.wav'),'utf8'),'new-bass');
});

test('a failed stem normalization discards partial new copies without changing the usable take', async t => {
  let runtime;
  runtime = await startTestServer(t,{services:{async prepareStems(){
    return {ok:true,stems:[{name:'bass',path:path.join(runtime.root,'new.wav')},{name:'drums',path:path.join(runtime.root,'missing.wav')}]};
  }}});
  const song=await uploadFixture(runtime,'original.wav','source');
  const oldPath=path.join(runtime.root,'old.wav');fs.writeFileSync(oldPath,'old');
  fs.writeFileSync(path.join(runtime.root,'new.wav'),'new');
  const old=await runtime.storage.registerExisting({sourcePath:oldPath,kind:'stem',originalName:'bass.wav'});
  runtime.storage.associateStudyStems(song.id,[{name:'bass',id:old.id}]);
  const before=runtime.storage.summary();
  const result=await postJson(runtime,'/api/prepare-stems',{mediaId:song.id});
  assert.notEqual(result.status,200);
  assert.deepEqual(runtime.storage.summary(),before);
  assert.equal(runtime.storage.resolveStudySources(song.id,['bass'],{bass:old.id}).bass,runtime.storage.resolveMedia(old.id).path);
});

test('disconnected relink during source hashing does not claim the destination take', async t => {
  const runtime=await startTestServer(t);
  const original=await uploadFixture(runtime,'original.wav','same-source');
  const target=await uploadFixture(runtime,'target.wav','same-source');
  const oldStem=path.join(runtime.root,'bass.wav');fs.writeFileSync(oldStem,'saved-bass');
  const bass=await runtime.storage.registerExisting({sourcePath:oldStem,kind:'stem',originalName:'bass.wav'});
  const hash=require('node:crypto').createHash('sha256').update('same-source').digest('hex');
  const saved=await runtime.storage.saveSession({app:'ChordPilot',version:1,audio:{...original,content_sha256:hash},chart:{stems:{ok:true,stems:[{name:'bass',id:bass.id}]}}});
  fs.unlinkSync(runtime.storage.resolveMedia(original.id).path);
  const targetPath=runtime.storage.resolveMedia(target.id).path, read=fs.createReadStream;
  let ready,release;
  const started=new Promise(resolve=>ready=resolve);
  const done=new Promise(resolve=>{
    const originalRelink=runtime.storage.relinkSavedStems;
    runtime.storage.relinkSavedStems=async(...args)=>{
      try{return await originalRelink(...args);}finally{resolve();}
    };
  });
  fs.createReadStream=function(file,...args){
    if(file!==targetPath)return read.call(this,file,...args);
    const stream=new(require('node:stream').PassThrough)();
    release=()=>read.call(fs,file,...args).pipe(stream);ready();return stream;
  };
  const route='/api/sessions/'+saved.id+'/relink-stems';
  const req=http.request(runtime.url+route,{method:'POST',headers:{'Content-Type':'application/json'}});
  const ended=new Promise(resolve=>{req.on('error',resolve);req.on('close',resolve);});
  try{
    req.end(JSON.stringify({mediaId:target.id}));await started;req.destroy();await ended;
    await new Promise(resolve=>setTimeout(resolve,30));release();await done;
  }finally{fs.createReadStream=read;}
  assert.throws(()=>runtime.storage.resolveStudySources(target.id,['bass']),/unavailable/);
  assert.equal((await postJson(runtime,route,{mediaId:target.id})).status,200);
  assert.equal(runtime.storage.resolveStudySources(target.id,['bass']).bass,runtime.storage.resolveMedia(bass.id).path);
});

for(const route of ['/api/prepare-stems','/api/analyze']) test('original replacement during ' + route + ' media registration rejects the whole publication', async t=>{
  let runtime;
  const prepare=async()=>({ok:true,stems:[{name:'bass',path:path.join(runtime.root,'new.wav')}]});
  runtime=await startTestServer(t,{services:{prepareStems:prepare,async analyze(){return {bars:[],stems:await prepare()};}}});
  const song=await uploadFixture(runtime,'original.wav','original-recording');
  const source=runtime.storage.resolveMedia(song.id).path;
  const expected=require('node:crypto').createHash('sha256').update('original-recording').digest('hex');
  const priorPath=path.join(runtime.root,'old.wav');fs.writeFileSync(priorPath,'prior');
  fs.writeFileSync(path.join(runtime.root,'new.wav'),'new-take');
  const prior=await runtime.storage.registerExisting({sourcePath:priorPath,kind:'stem',originalName:'bass.wav'});
  runtime.storage.associateStudyStems(song.id,[{name:'bass',id:prior.id}]);
  const before=runtime.storage.summary(), normalize=runtime.storage.normalizeChart;
  runtime.storage.normalizeChart=async(...args)=>{
    const chart=await normalize(...args);
    const stat=fs.statSync(source);fs.writeFileSync(source,'replaced-recording');fs.utimesSync(source,stat.atime,stat.mtime);
    return chart;
  };
  const result=await postJson(runtime,route,{mediaId:song.id,expectedSourceHash:expected});
  assert.equal(result.status,409,JSON.stringify(result.body));
  assert.equal(result.body.error.code,'SOURCE_UNVERIFIED');
  assert.deepEqual(runtime.storage.summary(),before);
  assert.equal(runtime.storage.resolveStudySources(song.id,['bass'],{bass:prior.id}).bass,runtime.storage.resolveMedia(prior.id).path);
  fs.writeFileSync(source,'original-recording');
  runtime.storage.normalizeChart=normalize;
  const retry=await postJson(runtime,route,{mediaId:song.id,expectedSourceHash:expected});
  assert.equal(retry.status,200,JSON.stringify(retry.body));
});

test("disconnected queued source jobs skip inference and let another tab proceed",async t=>{
 let calls=0;
 const names=["analyze","prepareStems","analyzeRange","analyzeStructure","analyzeDrums","analyzeMelody"];
 const runtime=await startTestServer(t,{services:Object.fromEntries(names.map(name=>[name,async()=>{calls++;return {ok:true,events:[],bars:[],stems:[]};}]))});
 const source=await uploadFixture(runtime,"source.wav","recording");
 const p=runtime.storage.resolveMedia(source.id).path;
 const v=await runtime.storage.registerExisting({sourcePath:p,kind:"stem",originalName:"vocal.wav"});
 const d=await runtime.storage.registerExisting({sourcePath:p,kind:"stem",originalName:"drum.wav"});
 runtime.storage.associateStudyStems(source.id,[{name:"vocals",id:v.id},{name:"drums",id:d.id}]);
 let release,ready;
 const blocked=new Promise(resolve=>ready=resolve);
 const blocker=runtime.queue.enqueue("blocker",()=>new Promise(resolve=>{release=resolve;ready();}));
 await blocked;
 const routes=[["analyze",{}],["prepare-stems",{}],["analyze-range",{sources:["full_mix"],start:0,end:1}],["analyze-structure",{grid:{duration:2,bars:[{start:0}]}}],["analyze-drums",{}],["analyze-melody",{}]];
 const pending=routes.map(([route,extras])=>{
  const req=http.request(runtime.url+"/api/"+route,{method:"POST",headers:{"Content-Type":"application/json"}});
  const done=new Promise(resolve=>{req.on("error",resolve);req.on("close",resolve);});
  req.end(JSON.stringify({mediaId:source.id,...extras}));return {req,done};
 });
 try{
  for(let i=0;i<100&&runtime.queue.state().queued<routes.length;i++)await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(runtime.queue.state().queued,routes.length);
  pending.forEach(({req})=>req.destroy());await Promise.all(pending.map(({done})=>done));
  await new Promise(resolve=>setTimeout(resolve,30));
 }finally{release();await blocker;await runtime.queue.idle();}
 assert.equal(calls,0,"cancelled jobs must not start backend inference");
 assert.equal((await postJson(runtime,"/api/analyze-range",{mediaId:source.id,sources:["full_mix"],start:0,end:1})).status,200);
 assert.equal(calls,1);
});

for(const [route,registration] of [['/api/preview','normalizeMedia'],['/api/exports/audio','registerExisting']])test('source changed during '+route+' registration cannot expose generated output',async t=>{
 let runtime;
 runtime=await startTestServer(t,{services:{
   async processAudioPreview(){const output=path.join(runtime.root,"preview.wav");fs.writeFileSync(output,"preview bytes");return {path:output};},
   async exportAudioTrack({outputPath}){fs.writeFileSync(outputPath,"export bytes");return {ok:true};}
 }});
 const song=await uploadFixture(runtime,"source.wav","original-source");
 const source=runtime.storage.resolveMedia(song.id).path;
 const expected=require("node:crypto").createHash("sha256").update("original-source").digest("hex");
 const priorPath=path.join(runtime.root,"prior.wav");fs.writeFileSync(priorPath,"published");
 const prior=await runtime.storage.registerExisting({sourcePath:priorPath,kind:"export"});
 const before=runtime.storage.summary();
 const register=runtime.storage[registration];
 runtime.storage[registration]=async(...args)=>{
   const result=await register(...args);
   const stat=fs.statSync(source);fs.writeFileSync(source,"replaced-source");fs.utimesSync(source,stat.atime,stat.mtime);
   return result;
 };
 const result=await postJson(runtime,route,{mediaId:song.id,format:"wav",expectedSourceHash:expected});
 assert.equal(result.status,409,JSON.stringify(result.body));assert.equal(result.body.error.code,"SOURCE_UNVERIFIED");
 assert.deepEqual(runtime.storage.summary(),before);
 assert.equal(fs.readFileSync(runtime.storage.resolveMedia(prior.id).path,"utf8"),"published");
});

for(const route of ['/api/prepare-stems','/api/analyze','/api/preview','/api/exports/audio']) test('legacy '+route+' cannot repin different source bytes at the service-to-publication boundary',async t=>{
 let runtime, mutate=true;
 const changedSource=audioPath=>{
  if(!mutate)return;
  const stat=fs.statSync(audioPath);
  fs.writeFileSync(audioPath,'replaced-source');fs.utimesSync(audioPath,stat.atime,stat.mtime);
 };
 const prepare=async({audioPath})=>{changedSource(audioPath);return {ok:true,stems:[{name:'bass',path:path.join(runtime.root,'new-stem.wav')}]};};
 runtime=await startTestServer(t,{services:{
   prepareStems:prepare,
   async analyze(payload){return {bars:[],stems:await prepare(payload)}},
   async processAudioPreview({audioPath}){const output=path.join(runtime.root,"preview.wav");fs.writeFileSync(output,"preview data");changedSource(audioPath);return {path:output};},
   async exportAudioTrack({sourcePath, outputPath}){fs.writeFileSync(outputPath,"export bytes");changedSource(sourcePath);return {ok:true};}
 }});
 const song=await uploadFixture(runtime,"source.wav","original-source");
 const source=runtime.storage.resolveMedia(song.id).path;
 const priorPath=path.join(runtime.root,"prior-stem.wav");fs.writeFileSync(priorPath,"prior");
 fs.writeFileSync(path.join(runtime.root,"new-stem.wav"),"new take");
 const prior=await runtime.storage.registerExisting({sourcePath:priorPath,kind:"stem",originalName:"bass.wav"});
 runtime.storage.associateStudyStems(song.id,[{name:"bass",id:prior.id}]);
 const before=runtime.storage.summary();
 // A legacy saved session may have no recorded fingerprint. Treat the
 // starting bytes as the operation identity, not a newly observed version.
 const result=await postJson(runtime,route,{mediaId:song.id,format:"wav"});
 assert.equal(result.status,409,JSON.stringify(result.body));
 assert.equal(result.body.error.code,"SOURCE_UNVERIFIED");
 assert.deepEqual(runtime.storage.summary(),before);
 assert.equal(runtime.storage.resolveStudySources(song.id,['bass'],{bass:prior.id}).bass,runtime.storage.resolveMedia(prior.id).path);
 fs.writeFileSync(source,"original-source");mutate=false;
 const retry=await postJson(runtime,route,{mediaId:song.id,format:"wav"});
 assert.equal(retry.status,200,JSON.stringify(retry.body));
});

test("web preview/export pins legacy original bytes without treating a derived stem as the original",async t=>{
 let runtime;
 const calls=[];
 runtime=await startTestServer(t,{services:{
  async processAudioPreview(payload){calls.push(payload);const filename=path.join(runtime.root,'preview.wav');fs.writeFileSync(filename,'derived preview');return {path:filename};},
  async exportAudioTrack(payload){calls.push(payload);fs.writeFileSync(payload.outputPath,'derived export');return {ok:true};}
 }});
 const audio=await uploadFixture(runtime,'source.wav','original source');
 const stem=await runtime.storage.registerExisting({sourcePath:runtime.storage.resolveMedia(audio.id).path,kind:'stem',originalName:'bass.wav'});
 const hash=require('node:crypto').createHash('sha256').update('original source').digest('hex');
 for(const route of ['/api/preview','/api/exports/audio']){
  assert.equal((await postJson(runtime,route,{mediaId:audio.id,format:'wav'})).status,200);
  assert.equal(calls.at(-1).expectedSourceHash,hash);
  assert.equal((await postJson(runtime,route,{mediaId:stem.id,format:'wav'})).status,200);
  assert.equal(calls.at(-1).expectedSourceHash,undefined);
 }
});

test("publication rejects a changed source media registration even when replacement bytes match",async t=>{
 let runtime;
 runtime=await startTestServer(t,{services:{async analyze(){return {bars:[]};}}});
 const audio=await uploadFixture(runtime,'source.wav','same bytes');
 const replacement=await uploadFixture(runtime,'other.wav','same bytes');
 const lookup=runtime.storage.resolveMedia;
 let registered=false;
 const normalize=runtime.storage.normalizeChart;
 runtime.storage.normalizeChart=async(...args)=>{const result=await normalize(...args);registered=true;return result;};
 runtime.storage.resolveMedia=id=>{
  if(registered && id===audio.id){const source=lookup(id),target=lookup(replacement.id);return {...source,path:target.path};}
  return lookup(id);
 };
 const result=await postJson(runtime,'/api/analyze',{mediaId:audio.id});
 assert.equal(result.status,409,JSON.stringify(result.body));
 assert.equal(result.body.error.code,'SOURCE_UNVERIFIED');
});

test("web analysis uses server-owned component receipt after same-ID replacement",async t=>{
 let calls=0;
 const services=createChordPilotServices({appRoot:path.resolve(__dirname,"../.."),pythonCandidates:[{command:"python"}],spawnImpl(){
   calls++;const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin={write(){},end(){}};
   queueMicrotask(()=>{child.stdout.emit("data",Buffer.from(JSON.stringify({ok:true,events:[]})));child.emit("close",0);});return child;
 }});
 const runtime=await startTestServer(t,{services});
 const song=await uploadFixture(runtime,"original.wav",Buffer.from("original"));
 const file=path.join(runtime.root,"take.wav");fs.writeFileSync(file,"take-one");
 const take=await runtime.storage.registerExisting({sourcePath:file,originalName:"take.wav",kind:"stem"});
 const hash=require("node:crypto").createHash("sha256").update("take-one").digest("hex");
 runtime.storage.associateStudyStems(song.id,["bass","drums","vocals"].map(name=>({...take,name,content_sha256:hash})));
 const stored=runtime.storage.resolveMedia(take.id).path, stat=fs.statSync(stored);
 fs.writeFileSync(stored,"take-two");fs.utimesSync(stored,stat.atime,stat.mtime);
 const routes=[["/api/analyze-range",{sources:["bass"],start:0,end:1}],["/api/analyze-drums",{}],["/api/analyze-melody",{}]];
 for(const [route,payload] of routes){
  const response=await postJson(runtime,route,{...payload,mediaId:song.id,expectedTakeHashes:{}});
  assert.equal(response.status,422,JSON.stringify(response.body));
  assert.match(response.body.error.message,/take changed/i);
 }
 assert.equal(calls,0);
 fs.writeFileSync(stored,"take-one");
 for(const [route,payload] of routes)assert.equal((await postJson(runtime,route,{...payload,mediaId:song.id})).status,200);
 assert.equal(calls,3);
 // Another tab publishes a fresh receipt for exactly the same ID/path.
 const newHash=require("node:crypto").createHash("sha256").update("take-two").digest("hex");
 fs.writeFileSync(stored,"take-two");
 runtime.storage.associateStudyStems(song.id,["bass","drums","vocals"].map(name=>({...take,name,content_sha256:newHash})));
 for(const [route,payload] of routes) {
   const name=route.endsWith("range")?"bass":route.endsWith("drums")?"drums":"vocals";
   const request={...payload,mediaId:song.id,expectedStemIds:{[name]:take.id}};
   const stale=await postJson(runtime,route,{...request,requestedTakeHashes:{[name]:hash}});
   assert.equal(stale.status,409,JSON.stringify(stale.body));
   assert.match(stale.body.error.message,/take changed/i);
   assert.equal((await postJson(runtime,route,{...request,requestedTakeHashes:{[name]:newHash}})).status,200);
 }
 assert.equal(calls,6);
});

test("web derived preview and export reject mismatched displayed receipt before encoding",async t=>{
 let runtime, calls=0;
 runtime=await startTestServer(t,{services:{
   async processAudioPreview(){calls++;const output=path.join(runtime.root,"derived-preview.wav");fs.writeFileSync(output,"generated");return {path:output};},
   async exportAudioTrack({outputPath}){calls++;fs.writeFileSync(outputPath,"generated");return {ok:true};}
 }});
 const file=path.join(runtime.root,"take.wav");fs.writeFileSync(file,"take-one");
 const take=await runtime.storage.registerExisting({sourcePath:file,originalName:"take.wav",kind:"stem"});
 const stored=runtime.storage.resolveMedia(take.id).path;fs.writeFileSync(stored,"take-two");
 const hash=text=>require("node:crypto").createHash("sha256").update(text).digest("hex");
 for(const route of ["/api/preview","/api/exports/audio"]){
   const stale=await postJson(runtime,route,{mediaId:take.id,format:"wav",expectedTrackHash:hash("take-one")});
   assert.equal(stale.status,409,JSON.stringify(stale.body));assert.equal(stale.body.error.code,"MEDIA_CHANGED");
 }
 assert.equal(calls,0);
 for(const route of ["/api/preview","/api/exports/audio"])assert.equal((await postJson(runtime,route,{mediaId:take.id,format:"wav",expectedTrackHash:hash("take-two")})).status,200);
 assert.equal(calls,2);
});

test("fingerprinted media URL cannot stream a same-ID replacement to an old tab",async t=>{
 const runtime=await startTestServer(t);
 const song=await uploadFixture(runtime,"track.wav",Buffer.from("original"));
 const hash=bytes=>require("node:crypto").createHash("sha256").update(bytes).digest("hex");
 const file=runtime.storage.resolveMedia(song.id).path,url=runtime.url+"/api/media/"+song.id;
 const range={headers:{Range:"bytes=0-3"}};
 const old=url+"?sha256="+hash("original");
 const good=await fetch(old,range);assert.equal(good.status,206);assert.equal(await good.text(),"orig");
 const stamp=fs.statSync(file);fs.writeFileSync(file,"replaced");fs.utimesSync(file,stamp.atime,stamp.mtime);
 const stale=await fetch(old,range);assert.equal(stale.status,409);assert.equal((await stale.json()).error.code,"MEDIA_CHANGED");
 const accepted=await fetch(url+"?sha256="+hash("replaced"),range);assert.equal(accepted.status,206);assert.equal(await accepted.text(),"repl");
 const malformed=await fetch(url+"?sha256=broken",range);assert.equal(malformed.status,400);
 fs.writeFileSync(file,"original");assert.equal((await fetch(old,range)).status,206);
});

test("preview publication rejects altered generated bytes and rolls back the unpublished receipt",async t=>{
 let runtime;const hash=require("node:crypto").createHash("sha256").update("expected").digest("hex");
 runtime=await startTestServer(t,{services:{async processAudioPreview(){
   const file=path.join(runtime.root,"derived.wav");fs.writeFileSync(file,"replaced");
   return {path:file,content_sha256:hash};
 }}});
 const song=await uploadFixture(runtime,"song.wav",Buffer.from("original"));
 const before=runtime.storage.summary();
 const rejected=await postJson(runtime,"/api/preview",{mediaId:song.id});
 assert.equal(rejected.status,409,JSON.stringify(rejected.body));assert.equal(rejected.body.error.code,"MEDIA_CHANGED");
 assert.deepEqual(runtime.storage.summary(),before);
 assert.equal(await fetch(runtime.url+"/api/media/"+song.id).then(r=>r.text()),"original");
});

test("guarded conditional byte range verifies receipt even with matching prior ETag and mtime",async t=>{
 const runtime=await startTestServer(t);
 const song=await uploadFixture(runtime,"track.wav",Buffer.from("original"));
 const hash=bytes=>require("node:crypto").createHash("sha256").update(bytes).digest("hex");
 const file=runtime.storage.resolveMedia(song.id).path,url=runtime.url+"/api/media/"+song.id,old=url+"?sha256="+hash("original");
 const prior=await fetch(old);assert.equal(prior.status,200);assert.match(prior.headers.get("cache-control"),/no-store/);assert.ok(prior.headers.get("etag"));
 const etag=prior.headers.get("etag");await prior.text();
 const stamp=fs.statSync(file);fs.writeFileSync(file,"replaced");fs.utimesSync(file,stamp.atime,stamp.mtime);
 const stale=await fetch(old,{headers:{"If-None-Match":etag,Range:"bytes=0-3"}});
 assert.equal(stale.status,409);assert.equal((await stale.json()).error.code,"MEDIA_CHANGED");
 const legacy=await fetch(url,{headers:{Range:"bytes=0-3"}});
 assert.equal(legacy.status,206);assert.equal(await legacy.text(),"repl");
});

test("web Passage Lab refuses same media registered as two selected source roles",async t=>{
 let calls=0;
 const services=createChordPilotServices({appRoot:path.resolve(__dirname,"../.."),pythonCandidates:[{command:"python"}],spawnImpl(){
  calls++;const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin={write(){},end(){}};
  queueMicrotask(()=>{child.stdout.emit("data",Buffer.from(JSON.stringify({ok:true})));child.emit("close",0);});return child;
 }});
 const runtime=await startTestServer(t,{services});
 const source=await uploadFixture(runtime,"source.wav",Buffer.from("opaque-original"));
 const file=path.join(runtime.root,"stem.wav");fs.writeFileSync(file,"opaque");
 const stem=await runtime.storage.registerExisting({sourcePath:file,kind:"stem",originalName:"stem.wav"});
 runtime.storage.associateStudyStems(source.id,[{name:"bass",id:stem.id},{name:"other",id:stem.id}]);
 const response=await postJson(runtime,"/api/analyze-range",{mediaId:source.id,sources:["bass","other"],start:.1,end:.5});
 assert.equal(response.status,422,JSON.stringify(response.body));assert.match(response.body.error.message,/same audio file/);assert.equal(calls,0);
});

test("guarded media must not reopen a changed path after verifying its digest",async t=>{
 const runtime=await startTestServer(t);
 const song=await uploadFixture(runtime,"track.wav",Buffer.from("original"));
 const file=runtime.storage.resolveMedia(song.id).path,backup=file+".old";
 const hash=require("node:crypto").createHash("sha256").update("original").digest("hex");
 const originalCreate=fs.createReadStream,probe=await fs.promises.open(file,"r"),prototype=Object.getPrototypeOf(probe);
 await probe.close();
 const originalHandleCreate=prototype.createReadStream;
 let changed=false;
 function replacePath(){
  if(changed)return;
  fs.renameSync(file,backup);fs.writeFileSync(file,"replaced");changed=true;
 }
 // The old path-based sendFile opens a second stream with a byte range;
 // the verified-descriptor implementation streams from the already open
 // handle. Inject the same replacement at the start of body streaming.
 fs.createReadStream=function(filename,options){
  if(path.resolve(String(filename))===path.resolve(file) && options && options.end!==undefined)replacePath();
  return originalCreate.apply(this,arguments);
 };
 prototype.createReadStream=function(options){
  if(options && options.end!==undefined)replacePath();
  return originalHandleCreate.apply(this,arguments);
 };
 try{
  const r=await fetch(runtime.url+"/api/media/"+song.id+"?sha256="+hash,{headers:{Range:"bytes=0-3"}});
  assert.equal(changed,true,"replacement was injected after hash and before body stream");
  if(r.status===206)assert.equal(await r.text(),"orig");
  else{assert.equal(r.status,409);assert.equal((await r.json()).error.code,"MEDIA_CHANGED");}
  assert.equal(fs.readFileSync(file,"utf8"),"replaced");
 }finally{fs.createReadStream=originalCreate;prototype.createReadStream=originalHandleCreate;}
});

test("verified descriptor preserves HEAD, suffix, conditional, and unsatisfiable range behavior",async t=>{
 const runtime=await startTestServer(t);
 const song=await uploadFixture(runtime,"track.wav",Buffer.from("original"));
 const hash=require("node:crypto").createHash("sha256").update("original").digest("hex");
 const url=runtime.url+"/api/media/"+song.id+"?sha256="+hash;
 const head=await fetch(url,{method:"HEAD"});assert.equal(head.status,200);assert.equal(head.headers.get("content-length"),"8");assert.equal(await head.text(),"");
 const etag=head.headers.get("etag");assert.ok(etag);
 const suffix=await fetch(url,{headers:{Range:"bytes=-3"}});assert.equal(suffix.status,206);assert.equal(suffix.headers.get("content-range"),"bytes 5-7/8");assert.equal(await suffix.text(),"nal");
 const satisfied=await fetch(url,{headers:{Range:"bytes=1-2","If-Range":etag}});assert.equal(satisfied.status,206);assert.equal(await satisfied.text(),"ri");
 const changed=await fetch(url,{headers:{Range:"bytes=1-2","If-Range":'"not-the-track"'}});assert.equal(changed.status,200);assert.equal(await changed.text(),"original");
 const fresh=await fetch(url,{headers:{"If-None-Match":etag,"Cache-Control":"max-age=0"}});assert.equal(fresh.status,304);assert.equal(await fresh.text(),"");
 const unsat=await fetch(url,{headers:{Range:"bytes=8-9"}});assert.equal(unsat.status,416);assert.equal(unsat.headers.get("content-range"),"bytes */8");assert.equal((await unsat.json()).error.code,"UNSATISFIABLE_MEDIA_RANGE");
 const multi=await fetch(url,{headers:{Range:"bytes=0-1,4-5"}});assert.equal(multi.status,200);assert.equal(await multi.text(),"original");
});

test("cancelled verified media reads stop digest work and close the descriptor before an exact retry",async t=>{
 const runtime=await startTestServer(t);
 const bytes=Buffer.alloc(512*1024,0x5a);
 const song=await uploadFixture(runtime,"opaque.wav",bytes);
 const hash=require("node:crypto").createHash("sha256").update(bytes).digest("hex");
 const url=runtime.url+"/api/media/"+song.id+"?sha256="+hash;
 const probe=await fs.promises.open(runtime.storage.resolveMedia(song.id).path,"r"),prototype=Object.getPrototypeOf(probe);
 await probe.close();
 const original=prototype.createReadStream;
 const controller=new AbortController();
 let target, chunks=0, complete=false;
 prototype.createReadStream=function(options){
  const stream=original.call(this,options);
  if(options?.start===0 && options.autoClose===false && !target){
   target=this;
   const iterator=stream[Symbol.asyncIterator].bind(stream);
   stream[Symbol.asyncIterator]=async function*(){
    try{
     for await(const chunk of {[Symbol.asyncIterator]:iterator}){
      chunks++;
      if(chunks===1)controller.abort();
      // Wait for the actual socket close to reach the HTTP server.
      await new Promise(r=>setTimeout(r,30));
      yield chunk;
     }
    }finally{complete=true;}
   };
  }
  return stream;
 };
 try{
  await assert.rejects(fetch(url,{signal:controller.signal}),{name:"AbortError"});
  const deadline=Date.now()+5000;
  while((!complete || target?.fd!==-1) && Date.now()<deadline)await new Promise(r=>setTimeout(r,10));
  assert.equal(complete,true);
  assert.equal(target?.fd,-1,"digest descriptor closed");
  assert.ok(chunks<8,`client aborted during the first of eight chunks, but read ${chunks}`);
  const retry=await fetch(url,{headers:{Range:"bytes=17-44"}});
  assert.equal(retry.status,206);
  assert.deepEqual(Buffer.from(await retry.arrayBuffer()),bytes.subarray(17,45));
 }finally{prototype.createReadStream=original;}
});

test("upload response rejects a changed original after metadata and retires unpublished cover",async t=>{
 const sha=value=>require('node:crypto').createHash('sha256').update(value).digest('hex');
 let mutate=true;
 const runtime=await startTestServer(t,{services:{async buildAudioPayload(file){
  const content_sha256=sha(fs.readFileSync(file));
  const coverPath=path.join(path.dirname(file),"opaque-cover.png");
  fs.writeFileSync(coverPath,"opaque");
  if(mutate){
   const stat=fs.statSync(file);fs.writeFileSync(file,"RIFFxxxx");fs.utimesSync(file,stat.atime,stat.mtime);
  }
  return {path:file,content_sha256,coverPath};
 }}});
 async function upload(){
  const form=new FormData();form.append("audio",new Blob(["RIFFdata"]),"same.wav");
  return fetch(runtime.url+"/api/media/upload",{method:"POST",body:form});
 }
 const first=await upload();
 assert.equal(first.status,409);
 assert.equal((await first.json()).error.code,"MEDIA_CHANGED");
 assert.deepEqual(fs.readdirSync(path.join(runtime.root,"data","media")),[]);
 assert.deepEqual(fs.readdirSync(path.join(runtime.root,"data","generated")),[]);
 mutate=false;const exact=await upload();assert.equal(exact.status,200);
 const audio=(await exact.json()).audio;
 assert.equal(audio.content_sha256,sha("RIFFdata"));
 assert.equal(fs.readFileSync(runtime.storage.resolveMedia(audio.id).path,"utf8"),"RIFFdata");
});

test("web rejects unsafe optional engine names and score modes before reaching services", async t=>{
  let calls=0, mode;
  const runtime=await startTestServer(t,{services:{
    async analyze(){calls++;return {bars:[{start:0,chord:'C'}]};},
    async exportChart({outputPath,musicxmlMode}){calls++;mode=musicxmlMode;fs.writeFileSync(outputPath,'score');}
  }});
  const media=await uploadFixture(runtime,'control.wav',studyWav([220]));
  const bad=await postJson(runtime,'/api/analyze',{mediaId:media.id,options:{notes_engine:'C:\\private\\command.exe'}});
  assert.equal(bad.status,400);assert.equal(calls,0);assert.doesNotMatch(JSON.stringify(bad.body),/private/);
  const badMode=await postJson(runtime,'/api/exports/chart',{format:'musicxml',chart:{title:'Control'},musicxmlMode:'../private'});
  assert.equal(badMode.status,400);assert.equal(calls,0);
  const good=await postJson(runtime,'/api/exports/chart',{format:'musicxml',chart:{title:'Control'},musicxmlMode:'full-score'});
  assert.equal(good.status,200);assert.equal(mode,'full-score');assert.equal(calls,1);
});

test("real Python optional engine analysis exports a fresh canonical session and full score",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"chordpilot-engine-fixtures-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const chord=path.join(root,"chord.py"), notes=path.join(root,"notes.py"), lyrics=path.join(root,"lyrics.py"), sheet=path.join(root,"sheet.py");
  fs.writeFileSync(chord,'import json\nprint(json.dumps({"segments":[{"start":0,"end":2,"chord":"Cmaj9"}]}))\n');
  fs.writeFileSync(notes,'import json\nfor i,(instrument,pitch,velocity) in enumerate([("electric_bass",48,67),("voice",72,90),("drums",36,105)]):\n print(json.dumps({"type":"note_start","index":i,"instrument":instrument,"pitch":pitch,"velocity":velocity,"time":0.1}))\n print(json.dumps({"type":"note_end","index":i,"time":0.3}))\nprint(json.dumps({"type":"done","notes":3}))\n');
  fs.writeFileSync(lyrics,'print("Untimed test reference.")\n');
  fs.writeFileSync(sheet,'print("M:4/4\\nL:1/8\\nQ:1/4=120\\nK:C\\n\\"C\\"z8|")\n');
  const backendScript=path.resolve(__dirname,"../../backend/chordpilot.py");
  const services=createChordPilotServices({appRoot:path.resolve(__dirname,"../.."),backendScript,
    env:{...process.env,CHORDPILOT_CHORDMINI_RUNNER:chord,CHORDPILOT_SHEETSAGE2_REFINED_RUNNER:sheet,CHORDPILOT_DETTATO_RUNNER:notes,CHORDPILOT_MOSS_MUSIC_8B_RUNNER:lyrics,CHORDPILOT_CACHE_DIR:path.join(root,"cache")},
    pythonCandidates:[{command:process.env.CHORDPILOT_PYTHON||(process.platform==="win32"?"py":"python3"),prefix:process.platform==="win32"&&!process.env.CHORDPILOT_PYTHON?["-3",backendScript]:[backendScript]}],
    tempDir:path.join(root,"tmp"),coverDir:path.join(root,"covers"),importDir:path.join(root,"imports"),previewDir:path.join(root,"preview")
  });
  const runtime=await startTestServer(t,{services});
  const original=await uploadFixture(runtime,"isolated-control.wav",studyWav([261.63,329.63,392],2));
  const response=await postJson(runtime,"/api/analyze",{mediaId:original.id,mode:"fast",options:{known_key:"C",chord_engine:"chordmini",notes_engine:"dettato",drum_engine:"dettato",lyrics_engine:"moss-music-8b",lyrics_enabled:true}});
  assert.equal(response.status,200,JSON.stringify(response.body));
  const chart=response.body.chart;
  assert.equal(chart.analysis_engine.chord_engine,"chordmini");
  assert.equal(chart.analysis_engine.bass_engine,"dettato");
  assert.equal(chart.drums.events[0].velocity,105);
  assert.equal(chart.melody.events[0].midi,72);
  assert.equal(chart.lyrics.timing,"untimed");assert.deepEqual(chart.lyrics.lines,[]);
  assert.ok(!JSON.stringify(chart).includes(root));
  assert.equal(chart.lyrics.source_path,undefined);
  const saved={app:"ChordPilot",version:1,audio:original,chart};
  runtime.storage.assertSessionSchema(saved);
  const receipt=await runtime.storage.saveSession(saved);
  const reopened=await runtime.storage.openSession(receipt.id);
  assert.equal(reopened.session.chart.drums.events[0].velocity,105);
  const out=await postJson(runtime,"/api/exports/chart",{chart,format:"musicxml",musicxmlMode:"full-score"});
  assert.equal(out.status,200,JSON.stringify(out.body));

  // A separate explicit model-clock project, with no real model downloads.
  const second=await uploadFixture(runtime,"model-grid-control.wav",studyWav([220],2.4));
  const model=await postJson(runtime,"/api/analyze",{mediaId:second.id,mode:"fast",options:{chord_engine:"sheetsage2-refined",sheetsage_grid:"model",notes_engine:"dettato",drum_engine:"dettato",lyrics_engine:"moss-music-8b",lyrics_enabled:true}});
  assert.equal(model.status,200,JSON.stringify(model.body));
  const grid=model.body.chart;
  assert.equal(grid.analysis_engine.sheetsage_clock.model_end,2);
  assert.ok(Math.abs(grid.analysis_engine.sheetsage_clock.recording_end-2.4)<.001);
  const savedGrid=await runtime.storage.saveSession({app:"ChordPilot",version:1,audio:second,chart:grid});
  const cold=createStorage({root:path.join(runtime.root,"data")});await cold.initialize();
  const reopenedGrid=(await cold.openSession(savedGrid.id)).session;
  for(const field of ["tracks","bass_transcription","lyrics"])assert.deepEqual(reopenedGrid.chart[field],grid[field],field);
  assert.deepEqual(reopenedGrid.chart.analysis_engine.sheetsage_clock,grid.analysis_engine.sheetsage_clock);
  assert.equal(reopenedGrid.chart.lyrics.timing,"untimed");
  assert.deepEqual(reopenedGrid.chart.lyrics.lines,[]);
  const nativeFile=path.join(root,"native.chordpilot-session.json");
  const nativeAudio={...second,path:runtime.storage.resolveMedia(second.id).path,content_sha256:require("node:crypto").createHash("sha256").update(studyWav([220],2.4)).digest("hex")};
  await services.writeSessionFile(nativeFile,{...reopenedGrid,audio:nativeAudio});
  const native=(await services.readSessionFile(nativeFile)).session;
  assert.equal(native.audio.exists,true);
  for(const field of ["tracks","bass_transcription","lyrics"])assert.deepEqual(native.chart[field],grid[field],field);
  assert.deepEqual(native.chart.analysis_engine.sheetsage_clock,grid.analysis_engine.sheetsage_clock);
  // Matching and changed relink bytes; the original saved evidence is untouched.
  const match=await uploadFixture(runtime,"identical.wav",studyWav([220],2.4));
  const different=await uploadFixture(runtime,"changed.wav",studyWav([440],2.4));
  const relink=mediaId=>postJson(runtime,"/api/sessions/"+savedGrid.id+"/relink-stems",{mediaId,verifyOnly:true});
  assert.equal((await relink(match.id)).status,200);
  assert.notEqual((await relink(different.id)).status,200);
  for(const format of ["musicxml","midi","txt"]){
    const exported=await postJson(runtime,"/api/exports/chart",{chart:reopenedGrid.chart,format,...(format==="musicxml"?{musicxmlMode:"full-score"}:{})});
    assert.equal(exported.status,200,JSON.stringify(exported.body));
    const downloaded=await fetch(runtime.url+exported.body.downloadUrl);
    assert.equal(downloaded.status,200);
    const bytes=Buffer.from(await downloaded.arrayBuffer());
    assert.ok(bytes.length>0);
    assert.ok(!bytes.includes("Untimed test reference."),"untimed words must not become timed cues");
  }
});

test("web /api/analyze surfaces allowlisted optional-engine errors and sanitizes host paths in soft stem/lyric errors", async t => {
  let analyzeImpl;
  const runtime = await startTestServer(t, {
    services: {
      async analyze(args) { return analyzeImpl(args); }
    }
  });
  const media = await uploadFixture(runtime, "sample.wav", studyWav([220], 2));

  // 1. Safe allowlisted OPTIONAL_ENGINE_USER error surfaces cleanly on HTTP 422
  analyzeImpl = async () => {
    throw Object.assign(new Error("Optional engine: full-recording analysis only; reset analysis start to zero."), { code: "OPTIONAL_ENGINE_USER" });
  };
  const userErr = await postJson(runtime, "/api/analyze", { mediaId: media.id, mode: "fast", options: { chord_engine: "chordmini" } });
  assert.equal(userErr.status, 422);
  assert.match(userErr.body.error.message, /reset analysis start to zero/i);

  // 2. Non-fatal stems.error & lyrics.error redact raw host paths in HTTP 200 payload
  analyzeImpl = async () => ({
    title: "Song", duration: 2, bars: [{ start: 0, chord: "C" }],
    stems: { ok: false, error: "Demucs failed at C:\\Users\\secret\\cache\\model.ckpt", stems: [] },
    lyrics: { ok: false, error: "whisper: cannot open /home/secret/private.wav", lines: [] }
  });
  const softErr = await postJson(runtime, "/api/analyze", { mediaId: media.id, mode: "fast", options: {} });
  assert.equal(softErr.status, 200);
  assert.ok(!softErr.body.chart.stems.error.includes("secret"));
  assert.ok(!softErr.body.chart.lyrics.error.includes("secret"));
});

test('native review uploaded through web session endpoints keeps valid edits without exposing its source path',async t=>{
 const runtime=await startTestServer(t,{services:{}});
 const {loadScript}=require('./helpers/load-script');
 const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','verifyTranscription','transcriptionReviewStatus']);
 const chart={source_path:'D:\\private-qa-user\\original.wav',duration:2,bars:[{start:0,chord:'C',bass_events:[{start:.1,end:1,midi:40}]}]};
 review.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:.1,end:.8,midi:40}]);
 review.verifyTranscription(chart,chart.bars[0],2,'bass',true);
 const original=JSON.stringify(chart);
 const result=await postJson(runtime,'/api/sessions',{app:'ChordPilot',version:1,chart});
 assert.equal(result.status,200,JSON.stringify(result.body));
 const id=result.body.id;
 for(const response of [
  result.body,
  await fetch(runtime.url+'/api/sessions/'+id).then(r=>r.json()),
  await fetch(runtime.url+'/api/sessions/'+id+'/download').then(r=>r.json())
 ]) {
  assert.equal(JSON.stringify(response).includes('private-qa-user'),false);
  const reopened=response.session?.chart||response.chart;
  assert.equal(review.transcriptionReviewStatus(reopened,reopened.bars[0],2,'bass'),'Verified');
  assert.equal(reopened.bars[0].transcription_review.bass.events[0].end,.8);
 }
 assert.equal(JSON.stringify(chart),original);
});

test("verified range refuses an in-place overwrite after hashing before body bytes",async t=>{
  const runtime=await startTestServer(t);
  const song=await uploadFixture(runtime,"track.wav",Buffer.from("original"));
  const file=runtime.storage.resolveMedia(song.id).path;
  const hash=s=>require("node:crypto").createHash("sha256").update(s).digest("hex");
  const url=runtime.url+"/api/media/"+song.id+"?sha256="+hash("original");
  const before=await fetch(url,{headers:{Range:"bytes=0-3"}});
  assert.equal(before.status,206);assert.equal(await before.text(),"orig");
  const probe=await fs.promises.open(file,"r"),proto=Object.getPrototypeOf(probe);await probe.close();
  const original=proto.createReadStream;
  let changed=false;
  proto.createReadStream=function(options){
    if(options?.end!==undefined&&!changed){
      // The same inode changes after digest/stat and immediately before body read.
      const old=fs.statSync(file,{bigint:true});
      fs.writeFileSync(file,"replaced");fs.utimesSync(file,Number(old.atimeNs)/1e9,Number(old.mtimeNs)/1e9);
      assert.equal(fs.statSync(file,{bigint:true}).ino,old.ino);
      changed=true;
    }
    return original.apply(this,arguments);
  };
  try{
    const stale=await fetch(url,{headers:{Range:"bytes=0-3"}});
    assert.equal(changed,true);
    const body=await stale.text();
    assert.equal(stale.status,409,`the old verified range must not serve changed bytes (status ${stale.status}, body ${body})`);
    assert.equal(JSON.parse(body).error.code,"MEDIA_CHANGED");
  }finally{proto.createReadStream=original;}
  const current=await fetch(runtime.url+"/api/media/"+song.id+"?sha256="+hash("replaced"),{headers:{Range:"bytes=0-3"}});
  assert.equal(current.status,206);assert.equal(await current.text(),"repl");
});

test("verified range never completes with changed in-place bytes during a body read",async t=>{
  const runtime=await startTestServer(t);
  const initial=Buffer.alloc(512*1024,0x5a),replacement=Buffer.alloc(initial.length,0x41);
  const song=await uploadFixture(runtime,"opaque.wav",initial),file=runtime.storage.resolveMedia(song.id).path;
  const hash=bytes=>require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  const url=runtime.url+"/api/media/"+song.id+"?sha256="+hash(initial);
  const probe=await fs.promises.open(file,"r"),proto=Object.getPrototypeOf(probe);await probe.close();
  const original=proto.createReadStream;
  let changed=false;
  proto.createReadStream=function(options){
    if(options?.end===undefined||changed)return original.apply(this,arguments);
    const stream=original.call(this,{...options,highWaterMark:16*1024});
    stream.once("data",()=>{
      // First verified chunk has been read; remaining descriptor contents are overwritten.
      fs.writeFileSync(file,replacement);changed=true;
    });
    stream.pause();
    return stream;
  };
  let response,body,transportError;const partial=[];
  try{
    try{
      response=await fetch(url,{headers:{Range:`bytes=0-${initial.length-1}`}});
      if(response.status===206){
        const reader=response.body.getReader();
        for(;;){const {done,value}=await reader.read();if(done)break;partial.push(Buffer.from(value));}
        body=Buffer.concat(partial);
      }

    }catch(error){transportError=error;}
    assert.equal(changed,true,"actual body reader was reached after digest");
    if(body)assert.equal(hash(body),hash(initial),"completed response must contain only verified bytes");
    else {
      assert.ok(response?.status===409||transportError,"mutation must fail closed");
      assert.ok(partial.every(chunk=>chunk.every(byte=>byte===0x5a)),"no altered byte may be emitted before abort");
    }
  }finally{proto.createReadStream=original;}
  const retry=await fetch(runtime.url+"/api/media/"+song.id+"?sha256="+hash(replacement),{headers:{Range:"bytes=17-44"}});
  assert.equal(retry.status,206);assert.deepEqual(Buffer.from(await retry.arrayBuffer()),replacement.subarray(17,45));
});
