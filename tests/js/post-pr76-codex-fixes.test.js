const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadScript } = require("./helpers/load-script");
const StemManifest = require("../../src/renderer/stem-manifest");
const { createChordPilotServices } = require("../../src/runtime/chordpilot-services");
const { createStorage } = require("../../src/web/storage");
const { audioContentHash } = require("../../src/runtime/source-identity");

test("mergeBar and deleteBar ignore malformed repeat_end values instead of corrupting or blocking", () => {
  const state = {
    selectedIndex: 0,
    activeIndex: 0,
    chart: {
      duration: 4,
      bars: [
        { number: 1, start: 0, chord: "C", repeat_end: "0x10", chord_events: [{ start: 0, end: 2, chord: "C" }] },
        { number: 2, start: 2, chord: "G", repeat_end: true, chord_events: [{ start: 2, end: 4, chord: "G" }] }
      ]
    }
  };
  const { mergeBar, deleteBar } = loadScript("src/renderer/actions.js", ["mergeBar", "deleteBar"], {
    state,
    hasChart: () => true,
    barEndTime: i => state.chart.bars[i + 1]?.start ?? state.chart.duration,
    barChordEvents: bar => bar.chord_events,
    cloneBar: bar => structuredClone(bar),
    syncBarChordSummary() {},
    renumberBars() {},
    renderBars() {},
    repeatEndCount: v => Number.isInteger(v) && v >= 1 && v <= 99 ? v : 0,
    setStatus() {}
  });
  mergeBar();
  assert.equal(state.chart.bars.length, 1);
  assert.equal(state.chart.bars[0].repeat_end, 0);
  state.chart.bars[0].repeat_end = 2.5;
  deleteBar();
  assert.equal(state.chart.bars.length, 0);
});

test("listenTranscriptionBar allows small final-bar rounding slack on duration", async () => {
  const statuses = [];
  let createdPlayer;
  class FakeAudio {
    constructor(url) { this.src = url; this.duration = 9.9996; this.currentTime = 0; this.paused = true; this.events = {}; createdPlayer = this; }
    addEventListener(name, cb) { this.events[name] = cb; }
    play() { this.paused = false; return Promise.resolve(); }
    pause() { this.paused = true; }
  }
  const chart = { stems: { ok: true, stems: [{ name: "bass", url: "file:///bass.wav", path: "bass.wav", exists: true }] } };
  const state = { chart, audio: { url: "file:///mix.wav", exists: true }, masterVolume: 0.8, playbackRate: 1 };
  const { listenTranscriptionBar, stopTranscriptionListen } = loadScript("src/renderer/transcription-review.js",
    ["listenTranscriptionBar", "stopTranscriptionListen"], {
      state, Audio: FakeAudio, StemManifest, elements: { audioPlayer: { pause() {} } },
      pauseStems() {}, stopStudyPlayback() {}, stopMetronome() {},
      setStatus: msg => statuses.push(msg), requestAnimationFrame: () => 1, cancelAnimationFrame() {}
    });
  await listenTranscriptionBar(chart, { start: 8 }, 10.0, "bass");
  assert.equal(createdPlayer.paused, false);
  assert.equal(statuses.length, 0);
  stopTranscriptionListen();
});

test("missingRestrictedPreviewStem rejects missing restricted lanes even when bundle.ok is true", () => {
  const state = {
    stemPlayers: [],
    soloStem: null,
    useStemMixPlayback: true,
    stemMixMemory: {
      active: true,
      soloStem: null,
      players: new Map([["bass", { muted: true, volume: 0.8 }]]),
      laneModes: new Map([["bass", "base"]])
    }
  };
  const { missingRestrictedPreviewStem } = loadScript("src/renderer/stems.js", ["missingRestrictedPreviewStem"], {
    state, window: { chordPilot: {} }
  });
  const missing = missingRestrictedPreviewStem(
    { ok: true, stems: [{ name: "bass", path: "bass.wav", exists: false, url: "" }] },
    { stems: { ok: true, stems: [] } }
  );
  assert.equal(missing, "bass");
});

test("study busy state updates analyzeBtn and recovers when switching studies mid-run", async () => {
  let updated = 0;
  const elements = {
    addBarBtn: {}, duplicateBarBtn: {}, splitBarBtn: {}, mergeBarBtn: {}, deleteBarBtn: {},
    analyzeBtn: { disabled: false }, reanalyzeChordsBtn: {}, reanalyzeLyricsBtn: {}, reanalyzeAllBtn: {},
    exportButtons: [], saveSessionBtn: {}, saveSessionAsBtn: {}
  };
  const state = {
    audio: { path: "song.wav", exists: true, url: "file:///song.wav" },
    chart: { duration: 10, bars: [{ start: 0, chord: "C" }], stems: { ok: false } },
    selectedIndex: 0, selectedChordEventIndex: 0,
    isAnalyzing: false, drumBusy: false, melodyBusy: false,
    studies: [], study: { busy: true, draft: { start: null, end: null, sources: ["full_mix"], settings: {} }, pendingRuns: [], requestGeneration: 1 }
  };
  const { updateButtons } = loadScript("src/renderer/shell.js", ["updateButtons"], {
    state, elements, hasChart: () => true, barEndTime: () => 10, barChordEvents: () => [],
    updateKeyControlState() {}, updateAudioPreviewState() {}, hasVocalStem: () => false
  });
  updateButtons();
  assert.equal(elements.analyzeBtn.disabled, true);
  state.study.busy = false;
  updateButtons();
  assert.equal(elements.analyzeBtn.disabled, false);

  const studyEnv = loadScript("src/renderer/study.js", ["newStudy", "analyzeStudySelection"], {
    state, elements: { audioPlayer: { duration: 10 } },
    createStudyState: () => ({ busy: false, draft: { start: null, end: null, sources: ["full_mix"], settings: {} }, pendingRuns: [], requestGeneration: 0 }),
    studyRangeError: () => "", studySettings: v => v, renderStudy() {},
    updateButtons: () => { updated++; }, syncPrototypeWorkspace() {}, setStatus() {},
    window: { chordPilot: { isWebRuntime: false, analyzeRange: async () => ({ chord: "C" }) } }
  });
  studyEnv.newStudy();
  assert.equal(updated, 1);

  // Mismatched audio (exists === false) must be blocked from Passage Lab analysis
  let blockedMsg = "";
  state.audio.exists = false;
  state.study.draft = { start: 0, end: 1, sources: ["full_mix"], settings: {} };
  const studyBlocked = loadScript("src/renderer/study.js", ["analyzeStudySelection"], {
    state, elements: { audioPlayer: { duration: 10 } },
    setStatus: msg => { blockedMsg = msg; },
    window: { chordPilot: { isWebRuntime: false, analyzeRange: () => { throw Error("should not run"); } } }
  });
  await studyBlocked.analyzeStudySelection();
  assert.match(blockedMsg, /unavailable|relink/i);
});

test("sourceMismatch sessions do not expose Full Mix export, section detection, or active studySourcePaths", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-mismatch-"));
  try {
    const audioA = path.join(dir, "a.wav");
    const audioB = path.join(dir, "b.wav");
    const stemBass = path.join(dir, "bass.wav");
    const sessionPath = path.join(dir, "s.chordpilot-session.json");
    fs.writeFileSync(audioA, "original-audio-content");
    fs.writeFileSync(audioB, "different-audio-content");
    fs.writeFileSync(stemBass, "saved-bass-stem");
    const hashA = await audioContentHash(audioA);
    fs.writeFileSync(sessionPath, JSON.stringify({
      app: "ChordPilot", version: 1,
      audio: { path: audioB, name: "a.wav", content_sha256: hashA },
      chart: { title: "T", duration: 2, bars: [{ start: 0, chord: "C" }], stems: { ok: true, stems: [{ name: "bass", path: stemBass }] } }
    }));
    const services = createChordPilotServices({
      tempDir: path.join(dir, "tmp"), coverDir: path.join(dir, "cov"),
      importDir: path.join(dir, "imp"), previewDir: path.join(dir, "prv"),
      makeUrl: p => `file:///${p}`
    });
    const loaded = await services.readSessionFile(sessionPath);
    assert.equal(loaded.session.audio.sourceMismatch, true);
    assert.equal(loaded.session.audio.exists, false);
    assert.throws(() => services.resolveStudySourcePaths(audioB, ["bass"]), /unavailable/i);
    services.relinkStudySources(audioB, audioA);
    assert.equal(services.resolveStudySourcePaths(audioA, ["bass"]).bass, stemBass);

    const { audioExportSourceForLane } = loadScript("src/renderer/timeline.js", ["audioExportSourceForLane"], {
      state: { audio: { path: audioB, exists: false, sourceMismatch: true }, chart: { title: "T" }, audioPreview: null }
    });
    assert.equal(audioExportSourceForLane("Full Mix", null), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("web storage relinkSavedStems converts missing file hash errors into 400 INVALID_STUDY instead of 500", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-relink-hash-"));
  try {
    const storage = createStorage({ root: dir });
    await storage.initialize();
    const tmp1 = storage.createTempPath(".wav"); fs.writeFileSync(tmp1, "orig-data");
    const orig = await storage.registerExisting({ sourcePath: tmp1, originalName: "song.wav", kind: "source" });
    const origPath = storage.resolveMedia(orig.id).path;
    const hash = await audioContentHash(origPath);
    const saved = await storage.saveSession({
      app: "ChordPilot", version: 1,
      audio: { id: orig.id, name: "song.wav", content_sha256: hash },
      chart: { title: "S", duration: 2, bars: [{ start: 0, chord: "C" }] }
    });
    const tmp2 = storage.createTempPath(".wav"); fs.writeFileSync(tmp2, "orig-data");
    const target = await storage.registerExisting({ sourcePath: tmp2, originalName: "song2.wav", kind: "source" });
    const targetPath = storage.resolveMedia(target.id).path;
    // Remove original file on disk while its metadata record remains -> should allow relink instead of throwing 500
    fs.unlinkSync(origPath);
    await storage.relinkSavedStems(saved.id, target.id);
    // Remove target file -> should throw StorageError INVALID_STUDY (400), not plain Error (500)
    fs.unlinkSync(targetPath);
    await assert.rejects(() => storage.relinkSavedStems(saved.id, target.id), err => err.code === "INVALID_STUDY");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("bassNotationDiagnostics renders displaced overlap reason instead of calling drawn notes not drawn", () => {
  function makeNode(tag) {
    return {
      tag, className: "", textContent: "", children: [],
      append(...nodes) { this.children.push(...nodes); }
    };
  }
  const { bassNotationDiagnostics } = loadScript("src/renderer/bass-view.js", ["bassNotationDiagnostics"], {
    document: { createElement: makeNode },
    BassTuning: { pitchName: () => "B2" }
  });
  const el = bassNotationDiagnostics([{
    bar: 1, midi: 47, start: 0.5, end: 1.5,
    reason: "Overlapping pitches cannot be represented exactly in the single bass voice. The written onset is displaced; original audio timing is retained."
  }]);
  assert.match(el.children[0].textContent, /displaced/i);
  assert.doesNotMatch(el.children[0].textContent, /not drawn/i);
  assert.match(el.children[2].children[0].textContent, /written onset is displaced/i);
});
