const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createStorage } = require("../../src/web/storage");
const { createSerialQueue, createLogBroker } = require("../../src/web/work-queue");
const { createWebApp } = require("../../src/web/app");
const { createChordPilotServices } = require("../../src/runtime/chordpilot-services");

async function startServer(t, serviceOverrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-pr85-"));
  const storage = createStorage({ root: path.join(root, "data"), cacheRoot: path.join(root, "data", "cache") });
  storage.initialize();
  const queue = createSerialQueue();
  const logBroker = createLogBroker();
  const app = createWebApp({
    storage,
    queue,
    logBroker,
    uploadLimitBytes: 10 * 1024 * 1024,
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

test("concurrent uploads sharing cached cover art succeed without moving the shared cover file", async (t) => {
  let sharedCover;
  const srv = await startServer(t, {
    buildAudioPayload: async () => ({ title: "Song", coverPath: sharedCover })
  });
  sharedCover = path.join(srv.root, "data", "tmp", `${"c".repeat(64)}.jpg`);
  fs.writeFileSync(sharedCover, Buffer.from("JPEGDATA"));

  const uploadOnce = async () => {
    const form = new FormData();
    form.append("audio", new Blob([Buffer.from("RIFF0000WAVEfmt ")], { type: "audio/wav" }), "song.wav");
    const res = await fetch(`${srv.baseUrl}/api/media/upload`, { method: "POST", body: form });
    return { status: res.status, body: await res.json() };
  };
  const [r1, r2] = await Promise.all([uploadOnce(), uploadOnce()]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.ok(r1.body.audio.cover?.id);
  assert.ok(r2.body.audio.cover?.id);
  assert.equal(fs.existsSync(sharedCover), true);
});

test("POST /api/preview surfaces 409 MEDIA_CHANGED instead of 422 when stem changes mid-encode", async (t) => {
  const srv = await startServer(t, {
    processAudioPreview: async () => {
      throw Object.assign(new Error("Stem changed"), { code: "MEDIA_CHANGED" });
    }
  });
  const wav = path.join(srv.root, "stem.wav");
  fs.writeFileSync(wav, Buffer.from("RIFF0000WAVEfmt "));
  const stem = await srv.storage.registerExisting({ sourcePath: wav, name: "bass.wav", kind: "stem" });
  const hash = crypto.createHash("sha256").update(Buffer.from("RIFF0000WAVEfmt ")).digest("hex");

  const res = await fetch(`${srv.baseUrl}/api/preview`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mediaId: stem.id, semitones: 2, tempoRate: 1, expectedTrackHash: hash })
  });
  const body = await res.json();
  assert.equal(res.status, 409);
  assert.equal(body.error.code, "MEDIA_CHANGED");
});

test("sendVerifiedMedia strips verified media headers on 416 range error", async (t) => {
  const srv = await startServer(t);
  const wav = path.join(srv.root, "clip.wav");
  const bytes = Buffer.from("RIFF0000WAVEfmt ");
  fs.writeFileSync(wav, bytes);
  const media = await srv.storage.registerExisting({ sourcePath: wav, name: "clip.wav", kind: "source" });
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");

  const res = await fetch(`${srv.baseUrl}/api/media/${media.id}?sha256=${hash}`, {
    headers: { Range: "bytes=9999-10000" }
  });
  assert.equal(res.status, 416);
  assert.equal((res.headers.get("etag") || "").includes(hash), false);
  assert.equal(res.headers.get("last-modified"), null);
  assert.equal(res.headers.get("content-disposition"), null);
});

test("desktop and web session reopen mark full-mix lyrics stale on contradictory source_content_sha256", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-lyric-reopen-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wav = path.join(root, "song.wav");
  const bytes = Buffer.from("RIFF0000WAVEfmt actual");
  fs.writeFileSync(wav, bytes);
  const realHash = crypto.createHash("sha256").update(bytes).digest("hex");
  const otherHash = "a".repeat(64);
  assert.notEqual(realHash, otherHash);

  // Desktop readSessionFile: legacy session without audio.content_sha256, explicit full-mix lyric receipt.
  const sessionPath = path.join(root, "legacy.chordpilot-session.json");
  fs.writeFileSync(sessionPath, JSON.stringify({
    app: "ChordPilot",
    version: 1,
    audio: { path: wav, name: "song.wav" },
    chart: {
      title: "Song", tempo: 120, time_signature: "4/4", bars: [{ start: 0, end: 2, chord: "C" }],
      lyrics: { ok: true, source: "full mix", source_content_sha256: otherHash, lines: [{ start: 0.2, end: 1.0, text: "hi" }] }
    }
  }));
  const services = createChordPilotServices({
    tempDir: path.join(root, "tmp"), coverDir: path.join(root, "cov"),
    importDir: path.join(root, "imp"), previewDir: path.join(root, "prv")
  });
  const openedDesktop = await services.readSessionFile(sessionPath);
  assert.equal(openedDesktop.session.chart.lyrics.stale, true);

  // Web openSession: same legacy shape without audio.content_sha256.
  const storage = createStorage({ root: path.join(root, "data"), cacheRoot: path.join(root, "data", "cache") });
  storage.initialize();
  const media = await storage.registerExisting({ sourcePath: wav, name: "song.wav", kind: "source" });
  const saved = await storage.saveSession({
    app: "ChordPilot",
    version: 1,
    audio: { id: media.id, name: "song.wav" },
    chart: {
      title: "Song", tempo: 120, time_signature: "4/4", bars: [{ start: 0, end: 2, chord: "C" }],
      lyrics: { ok: true, source: "full mix", source_content_sha256: otherHash, lines: [{ start: 0.2, end: 1.0, text: "hi" }] }
    }
  });
  const openedWeb = await storage.openSession(saved.id);
  assert.equal(openedWeb.session.chart.lyrics.stale, true);
});

test("applyAudioPreview inline relink after SOURCE_UNVERIFIED accepts the chosen recording and retries", async () => {
  const actionsSource = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/actions.js"), "utf8");
  const stemManifestSource = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/stem-manifest.js"), "utf8");
  const chosenAudio = { path: "relinked.wav", url: "file:///relinked.wav", name: "relinked.wav", content_sha256: "b".repeat(64) };
  const initialAudio = { path: "old.wav", url: "file:///old.wav", name: "old.wav", exists: true, content_sha256: "b".repeat(64) };
  const state = {
    audio: initialAudio,
    chart: { bars: [{ start: 0, end: 2, chord: "C" }], key_offset: 2, duration: 2 },
    audioPreview: null,
    audioPreviewBusy: false,
    tuningReferenceHz: 440,
    isAnalyzing: false
  };
  let previewCalls = 0;
  const elements = {
    audioPlayer: { paused: true, currentTime: 0, src: "file:///old.wav", load() {}, pause() {}, removeAttribute() {} },
    analyzeBtn: { disabled: false },
    tempoRateInput: { value: "1" },
    keyOffsetInput: { value: "2" }
  };
  const ctx = vm.createContext({
    state,
    elements,
    window: {
      chordPilot: {
        isWebRuntime: false,
        chooseAudio: async () => chosenAudio,
        processAudio: async () => {
          previewCalls += 1;
          if (previewCalls === 1) throw Object.assign(new Error("Changed"), { code: "SOURCE_UNVERIFIED" });
          return { url: "file:///preview.wav", tempoRate: 1, semitones: 2 };
        }
      }
    },
    hasChart: () => true,
    syncMetaToState: () => {},
    ensureChartKeyState: () => {},
    ensureChartTempoState: () => {},
    tuningSemitones: () => 0,
    tuningCents: () => 0,
    formatCents: () => "0c",
    audioTempoRate: () => 1,
    resetAudioPreview: () => {},
    updateAudioPreviewState: () => {},
    beginLoading: () => () => {},
    setStatus: () => {},
    appendLog: () => {},
    showErrorDialog: () => {},
    setMediaPlaybackRate: () => {},
    renderStems: () => {},
    renderSourceInfo: () => {},
    updateProjectIdentity: () => {},
    stopManagedPlayback: () => {},
    resetStudyWorkspace: () => {}
  });
  vm.runInContext(stemManifestSource, ctx);
  vm.runInContext(actionsSource, ctx);

  await ctx.applyAudioPreview();
  assert.equal(previewCalls, 2);
  assert.equal(state.audio.path, "relinked.wav");
  assert.equal(state.audio.exists, true);
  assert.equal(state.audioPreview?.url, "file:///preview.wav");
  assert.equal(state.audioPreviewBusy, false);
});

test("splitBar preserves bass review basis when a note starts within 1ms before barline", () => {
  const reviewSource = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/transcription-review.js"), "utf8");
  const actionsSource = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/actions.js"), "utf8");
  const state = {
    selectedIndex: 0,
    activeIndex: 0,
    chart: {
      duration: 8,
      bars: [{
        number: 1, start: 4, chord: "C",
        bass_events: [{ start: 3.9995, end: 5.5, midi: 40 }],
        chord_events: [{ start: 4, end: 8, chord: "C" }]
      }]
    }
  };
  const ctx = vm.createContext({
    state,
    hasChart: () => true,
    cloneBar: b => JSON.parse(JSON.stringify(b)),
    splitEventsAtBoundary: (_evs, t) => [[{ start: 4, end: t, chord: "C" }], [{ start: t, end: 8, chord: "C" }]],
    getSelectedBar: () => state.chart.bars[state.selectedIndex],
    barEndTime: i => (i + 1 < state.chart.bars.length ? state.chart.bars[i + 1].start : state.chart.duration),
    renumberBars: () => {},
    renderBars: () => {},
    syncBarChordSummary: () => {},
    setStatus: () => {}
  });
  vm.runInContext(reviewSource, ctx);
  vm.runInContext(actionsSource, ctx);

  state.chart.bars[0].transcription_review = {
    bass: {
      events: [{ start: 4, end: 5.5, midi: 42 }],
      basis: ctx.transcriptionBasis(state.chart, state.chart.bars[0], 8, "bass"),
      verified: null
    }
  };
  ctx.splitBar();
  assert.equal(state.chart.bars.length, 2);
  assert.notEqual(ctx.transcriptionReviewStatus(state.chart, state.chart.bars[0], 6, "bass"), "Needs review");
  assert.equal(ctx.effectiveTranscriptionEvents(state.chart, state.chart.bars[0], 6, "bass")[0].midi, 42);
  assert.equal(
    state.chart.bars[0].transcription_review.bass.basis,
    ctx.transcriptionBasis(state.chart, state.chart.bars[0], 6, "bass")
  );
});

test("copyExistingLyricsToBars ignores stale generated lyric timestamps and prepareChartPrint rejects numbered warning", async () => {
  const actionsSource = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/actions.js"), "utf8");
  assert.match(actionsSource, /previous\.lyrics\?\.stale \? \[\] : previous\.lyrics\?\.lines \|\| \[\]/);

  const layoutSource = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/chart-layout.js"), "utf8");
  const ctx = vm.createContext({
    state: {
      chartRenderer: "numbered",
      chart: { bars: [{ start: 0, end: 2 }], melody: { ok: true, events: [{ start: 0.2, end: 0.8, midi: 60 }] } }
    },
    elements: {
      chartPreview: {
        clientWidth: 800,
        querySelector: sel => (sel === ".numbered-chart-warning" ? { textContent: "Could not prepare" } : null),
        style: { setProperty() {}, getPropertyValue: () => "" }
      }
    },
    document: { fonts: { ready: Promise.resolve() }, getElementById: () => null },
    hasChart: () => true,
    numberedChartKey: () => "C",
    renderChartPreview: () => {},
    setCompactChartPrinting: () => {}
  });
  vm.runInContext(layoutSource, ctx);
  await assert.rejects(() => ctx.prepareChartPrint(), /numbered score could not be rendered for PDF export/);
});
