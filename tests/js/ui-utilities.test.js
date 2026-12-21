const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript, plain } = require("./helpers/load-script");
const StemManifest = require("../../src/renderer/stem-manifest");

test("keyboard typing-target detection covers editable controls", () => {
  const { isTypingTarget, isSpaceTypingTarget } = loadScript(
    "src/renderer/keyboard.js",
    ["isTypingTarget", "isSpaceTypingTarget"],
    {}
  );
  for (const tagName of ["INPUT", "textarea", "Select"]) {
    assert.equal(isTypingTarget({ tagName }), true);
  }
  assert.equal(isTypingTarget({ tagName: "DIV", isContentEditable: true }), true);
  assert.equal(isTypingTarget({ tagName: "BUTTON" }), false);
  assert.equal(isTypingTarget(null), false);
  assert.equal(isSpaceTypingTarget({ tagName: "INPUT", type: "text" }), true);
  assert.equal(isSpaceTypingTarget({ tagName: "TEXTAREA" }), true);
  assert.equal(isSpaceTypingTarget({ tagName: "INPUT", type: "range" }), false);
  assert.equal(isSpaceTypingTarget({ tagName: "SELECT" }), false);
});

test("space toggles playback across non-text controls", async () => {
  let played = 0;
  let prevented = 0;
  const audioPlayer = {
    src: "file:///song.wav",
    paused: true,
    play() {
      played += 1;
      return Promise.resolve();
    },
    pause() {}
  };
  const { handleKeyboardShortcut } = loadScript("src/renderer/keyboard.js", ["handleKeyboardShortcut"], {
    elements: { audioPlayer },
    setStatus() {}
  });
  handleKeyboardShortcut({
    key: " ",
    code: "Space",
    target: { tagName: "INPUT", type: "range" },
    preventDefault() { prevented += 1; }
  });
  await Promise.resolve();
  assert.equal(played, 1);
  assert.equal(prevented, 1);

  handleKeyboardShortcut({
    key: " ",
    code: "Space",
    target: { tagName: "INPUT", type: "text" },
    preventDefault() { prevented += 1; }
  });
  assert.equal(played, 1);
  assert.equal(prevented, 1);
});

test("timeline labels adapt to width and export source", () => {
  const state = {
    chart: { title: "Song", bars: Array.from({ length: 64 }, (_, index) => ({ number: index + 1, chord: "C" })) },
    audio: { path: "source.wav", name: "source" }, audioPreview: null
  };
  const timeline = loadScript("src/renderer/timeline.js", ["barRegionLabel", "barLabelInterval", "audioExportSourceForLane"], {
    state,
    elements: {}, document: {},
    timelineBodyWidth: () => 800,
    barChordText: (bar) => bar.chord || "N.C."
  });
  assert.equal(timeline.barRegionLabel({ number: 2, chord: "Am" }, 1, 20), "Am");
  assert.equal(timeline.barRegionLabel({ number: 2, chord: "Am" }, 1, 6), "Am");
  assert.equal(timeline.barRegionLabel({ number: 2, chord: "Am" }, 1, 2), "");
  assert.equal(timeline.barLabelInterval(), 5);
  assert.deepEqual(plain(timeline.audioExportSourceForLane("Full Mix", null)), { path: "source.wav", label: "Song - full mix" });
  assert.deepEqual(plain(timeline.audioExportSourceForLane("vocals", { stem: { name: "vocals", path: "vocals.wav" } })), { path: "vocals.wav", label: "Song - vocals" });
  assert.equal(timeline.audioExportSourceForLane("other", null), null);
});

test("stem source-playback mode depends on the active editor", () => {
  const state = { currentView: "song", editorPanel: "arrange" };
  const { isSourcePlaybackMode } = loadScript("src/renderer/stems.js", ["isSourcePlaybackMode"], { state, elements: {} });
  assert.equal(isSourcePlaybackMode(), true);
  state.useStemMixPlayback = true;
  assert.equal(isSourcePlaybackMode(), false);
  state.useStemMixPlayback = false;
  state.editorPanel = "chart";
  assert.equal(isSourcePlaybackMode(), false);
  state.currentView = "home";
  state.editorPanel = "arrange";
  assert.equal(isSourcePlaybackMode(), false);
});

test("stem playback keeps source audible when stems cannot start", async () => {
  const audioPlayer = { currentTime: 4, muted: true, paused: false };
  const rejectedAudio = {
    currentTime: 4,
    muted: false,
    pause() {},
    play() { return Promise.reject(new Error("unavailable")); }
  };
  const state = {
    currentView: "song",
    editorPanel: "analysis",
    soloStem: null,
    stemPlayers: [{
      stem: { name: "vocals", url: "vocals.wav" },
      audio: rejectedAudio,
      soloBtn: null,
      muteBtn: null,
      muted: false
    }]
  };
  const { applyStemMix } = loadScript("src/renderer/stems.js", ["applyStemMix"], {
    state,
    elements: { audioPlayer }
  });
  assert.equal(await applyStemMix(), false);
  assert.equal(audioPlayer.muted, false);

  rejectedAudio.play = () => Promise.resolve();
  assert.equal(await applyStemMix(), true);
  assert.equal(audioPlayer.muted, true);
});

test("an unreadable solo clears only the current solo and keeps the mix audible", async () => {
  let finishOld;
  let indicator = false;
  const logs = [];
  const audioPlayer = { currentTime: 4, muted: false, paused: false };
  const piano = {
    stem: { name: "piano", url: "piano.wav" },
    isExtra: true,
    audio: { currentTime: 4, error: { code: 4 }, pause() {}, play: () => new Promise((_res, reject) => { finishOld = reject; }) },
    soloBtn: { classList: { toggle: (_name, value) => { indicator = value; } } },
    muted: true
  };
  const guitar = {
    stem: { name: "guitar", url: "guitar.wav" },
    isExtra: true,
    audio: { currentTime: 4, pause() {}, play: () => Promise.resolve() },
    muted: true
  };
  const state = { currentView: "analysis", soloStem: "piano", stemPlayers: [piano, guitar] };
  const { applyStemMix } = loadScript("src/renderer/stems.js", ["applyStemMix"], {
    state, elements: { audioPlayer }, appendLog: (line) => logs.push(line)
  });
  const old = applyStemMix();
  state.soloStem = "guitar";
  assert.equal(await applyStemMix(), true);
  finishOld(new Error("media unavailable"));
  assert.equal(await old, false);
  assert.equal(state.soloStem, "guitar");
  assert.equal(audioPlayer.muted, true);
  assert.deepEqual(logs, []);

  state.soloStem = "piano";
  piano.audio.play = () => Promise.reject(new Error("media unavailable"));
  assert.equal(await applyStemMix(), false);
  assert.equal(state.soloStem, null);
  assert.equal(indicator, false);
  assert.equal(audioPlayer.muted, false);
  assert.match(logs[0], /piano.*full mix/i);
});

test("stem volume slider updates live stem playback", async () => {
  const audioPlayer = { muted: false, paused: false };
  let resolveStemPlay;
  let playCalls = 0;
  const player = {
    stem: { name: "vocals", url: "vocals.wav" },
    audio: {
      currentTime: 0,
      volume: 0.8,
      pause() {},
      play() {
        playCalls += 1;
        return new Promise((resolve) => { resolveStemPlay = resolve; });
      }
    },
    volume: 0.8,
    muted: false
  };
  const state = {
    currentView: "song",
    editorPanel: "arrange",
    masterVolume: 0.5,
    soloStem: null,
    stemPlayers: [player]
  };
  let masterApplied = 0;

  const { setStemVolume } = loadScript("src/renderer/stems.js", ["setStemVolume"], {
    state,
    elements: { audioPlayer },
    applyMasterVolume() {
      masterApplied += 1;
      state.stemPlayers.forEach((stemPlayer) => {
        stemPlayer.audio.volume = Math.max(0, Math.min(1, stemPlayer.volume * state.masterVolume));
      });
    }
  });

  const mixPromise = setStemVolume(player, "0.25");
  assert.equal(player.volume, 0.25);
  assert.equal(player.audio.volume, 0.125);
  assert.equal(masterApplied, 1);
  assert.equal(state.useStemMixPlayback, true);
  assert.equal(playCalls, 1);
  assert.equal(audioPlayer.muted, true);
  resolveStemPlay();
  assert.equal(await mixPromise, true);
  assert.equal(audioPlayer.muted, true);

  const secondMixPromise = setStemVolume(player, "0.5");
  assert.equal(player.volume, 0.5);
  assert.equal(player.audio.volume, 0.25);
  resolveStemPlay();
  assert.equal(await secondMixPromise, true);
});

test("rendered stems use transposed previews and preserve lane mix", () => {
  const createdAudio = [];
  function FakeAudio(url) {
    this.url = url;
    this.src = url;
    this.currentTime = 0;
    this.pause = () => {};
    createdAudio.push(this);
  }
  const state = {
    audioPreview: {
      stems: {
        ok: true,
        stems: [
          { name: "vocals", path: "preview-vocals.wav", url: "file:///preview-vocals.wav" },
          { name: "drums", path: "preview-drums.wav", url: "file:///preview-drums.wav" }
        ]
      }
    },
    soloStem: "vocals",
    stemPlayers: [{
      stem: { name: "vocals" },
      audio: { pause() {}, src: "old" },
      muted: true,
      volume: 0.34
    }]
  };
  const { renderStems } = loadScript("src/renderer/stems.js", ["renderStems"], {
    state,
    elements: { audioPlayer: { muted: true } },
    Audio: FakeAudio,
    appendLog() {},
    renderTimeline() {},
    applyMasterVolume() {},
    applyPlaybackRate() {},
    applyStemMix() {}
  });

  renderStems({
    ok: true,
    stems: [
      { name: "vocals", path: "source-vocals.wav", url: "file:///source-vocals.wav" },
      { name: "drums", path: "source-drums.wav", url: "file:///source-drums.wav" }
    ]
  });

  assert.equal(state.stemPlayers.length, 2);
  assert.equal(state.stemPlayers[0].stem.path, "preview-vocals.wav");
  assert.equal(state.stemPlayers[0].stem.source_path, undefined);
  assert.equal(state.stemPlayers[0].muted, true);
  assert.equal(state.stemPlayers[0].volume, 0.34);
  assert.equal(state.soloStem, "vocals");
  assert.deepEqual(createdAudio.map((audio) => audio.url), ["file:///preview-vocals.wav", "file:///preview-drums.wav"]);
});

test("transposed preview mix stays audible when matching preview stems are missing", () => {
  const state = {
    audioPreview: {
      path: "preview-mix.wav",
      url: "file:///preview-mix.wav",
      stems: {
        ok: true,
        stems: []
      }
    },
    soloStem: null,
    stemPlayers: [{
      stem: { name: "vocals" },
      audio: { pause() {}, src: "old" },
      muted: false,
      volume: 0.8
    }]
  };
  const logs = [];
  const { renderStems } = loadScript("src/renderer/stems.js", ["renderStems"], {
    state,
    elements: { audioPlayer: { muted: true } },
    Audio: function FakeAudio(url) {
      this.src = url;
      this.pause = () => {};
    },
    appendLog(message) { logs.push(message); },
    renderTimeline() {},
    applyMasterVolume() {},
    applyPlaybackRate() {},
    applyStemMix() {}
  });

  renderStems({ ok: true, stems: [{ name: "vocals", path: "vocals.wav", url: "file:///vocals.wav" }] });
  assert.equal(state.stemPlayers.length, 0);
  assert.equal(state.soloStem, null);
  assert.equal(state.audioPreview.url, "file:///preview-mix.wav");
  assert.match(logs.at(-1), /preview mix/);
});

test("stem player recovery restores controls when timeline renders after transpose", () => {
  const state = {
    audioPreview: null,
    soloStem: null,
    stemPlayers: []
  };
  const { ensureStemPlayersForTimeline } = loadScript("src/renderer/stems.js", ["ensureStemPlayersForTimeline"], {
    state,
    elements: { audioPlayer: { muted: true } },
    Audio: function FakeAudio(url) {
      this.src = url;
      this.pause = () => {};
    }
  });

  assert.equal(ensureStemPlayersForTimeline({
    ok: true,
    stems: [{ name: "bass", path: "bass.wav", url: "file:///bass.wav" }]
  }), true);
  assert.equal(state.stemPlayers.length, 1);
  assert.equal(state.stemPlayers[0].stem.name, "bass");
  assert.equal(ensureStemPlayersForTimeline({
    ok: true,
    stems: [{ name: "drums", path: "drums.wav", url: "file:///drums.wav" }]
  }), false);
  assert.equal(state.stemPlayers[0].stem.name, "bass");
});

test("syncStemTime uses slewing for small drift and hard seek on seek/catastrophic drift", () => {
  const audioPlayer = { currentTime: 10.0, playbackRate: 1.0, paused: false };
  const player = {
    audio: { currentTime: 9.90, playbackRate: 1.0, seeking: false },
    stem: { name: "vocals" }
  };
  const state = { playbackRate: 1.0 };
  const { syncStemTime } = loadScript("src/renderer/stems.js", ["syncStemTime"], {
    state,
    elements: { audioPlayer }
  });

  // 1. Small drift (-100ms) on continuous playback (isSeek: false)
  // Should NOT hard-seek currentTime, should slew playbackRate faster (> 1.0)
  syncStemTime(player, { isSeek: false });
  assert.equal(player.audio.currentTime, 9.90, "currentTime should not jump for small drift");
  assert.ok(player.audio.playbackRate > 1.0, "playbackRate should slew faster to catch up");

  // 2. In-sync (< 25ms drift)
  player.audio.currentTime = 9.99;
  syncStemTime(player, { isSeek: false });
  assert.equal(player.audio.playbackRate, 1.0, "playbackRate should return to baseRate when in sync");

  // 3. Leading ahead (+100ms drift)
  player.audio.currentTime = 10.10;
  syncStemTime(player, { isSeek: false });
  assert.equal(player.audio.currentTime, 10.10, "currentTime should not jump for small leading drift");
  assert.ok(player.audio.playbackRate < 1.0, "playbackRate should slew slower when leading");

  // 4. Catastrophic drift (> 400ms)
  player.audio.currentTime = 8.0;
  syncStemTime(player, { isSeek: false });
  assert.equal(player.audio.currentTime, 10.0, "catastrophic drift should trigger hard seek");
  assert.equal(player.audio.playbackRate, 1.0, "playbackRate should reset on hard seek");

  // 5. Explicit seek (isSeek: true)
  audioPlayer.currentTime = 25.0;
  syncStemTime(player, { isSeek: true });
  assert.equal(player.audio.currentTime, 25.0, "isSeek: true should instantly hard seek to masterTime");
});

test("key changes trigger an audio preview and reject overlapping renders", () => {
  const state = { audioPreviewBusy: false };
  let changed = 0;
  let previewed = 0;
  let rendered = 0;
  let previewOptions = null;
  const { changeKeyWithAudioPreview } = loadScript("src/renderer/actions.js", ["changeKeyWithAudioPreview"], {
    state,
    renderMeta() { rendered += 1; },
    setStatus(message) { state.status = message; },
    showErrorDialog() {}
  });

  assert.equal(changeKeyWithAudioPreview(() => { changed += 1; return true; }, (options) => { previewOptions = options; previewed += 1; }), true);
  assert.equal(changed, 1);
  assert.equal(previewed, 1);
  assert.equal(previewOptions.silentMissingSource, true);

  state.audioPreviewBusy = true;
  assert.equal(changeKeyWithAudioPreview(() => { changed += 1; return true; }, () => { previewed += 1; }), false);
  assert.equal(changed, 1);
  assert.equal(previewed, 1);
  assert.equal(rendered, 1);
  assert.match(state.status, /finish/);
});

test("key changes keep chart transpose when preview source is unavailable", async () => {
  const state = { audioPreviewBusy: false };
  let dialogs = 0;
  let changed = 0;
  const { changeKeyWithAudioPreview, isMissingAudioPreviewSourceError } = loadScript(
    "src/renderer/actions.js",
    ["changeKeyWithAudioPreview", "isMissingAudioPreviewSourceError"],
    {
      state,
      renderMeta() {},
      setStatus(message) { state.status = message; },
      showErrorDialog() { dialogs += 1; }
    }
  );

  assert.equal(isMissingAudioPreviewSourceError(new Error(
    "Error invoking remote method 'audio:process': Error: Choose an audio file before applying audio preview."
  )), true);

  assert.equal(changeKeyWithAudioPreview(
    () => { changed += 1; return true; },
    () => Promise.reject(new Error("Choose an audio file before applying audio preview."))
  ), true);

  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(changed, 1);
  assert.equal(dialogs, 0);
  assert.match(state.status, /source audio is unavailable/);
});

test("automatic transpose never opens the audio picker for a missing source", async () => {
  const state = {
    audio: { path: "missing.wav", url: "file:///missing.wav", exists: true },
    chart: { key: "D", detected_key: "C", key_offset: 2, tempo: 120, detected_tempo: 120, bars: [{ chord: "D" }] },
    audioPreview: null,
    audioPreviewBusy: false
  };
  const elements = {
    audioPlayer: { currentTime: 0, paused: true },
    loadingText: { textContent: "" }
  };
  let pickerCalls = 0;
  let dialogs = 0;
  const { applyAudioPreview } = loadScript("src/renderer/actions.js", ["applyAudioPreview"], {
    StemManifest,
    state,
    elements,
    window: {
      chordPilot: {
        chooseAudio() { pickerCalls += 1; },
        processAudio() { return Promise.reject(new Error("Choose an audio file before applying audio preview.")); }
      }
    },
    hasChart() { return true; },
    syncMetaToState() {},
    ensureChartKeyState() {},
    ensureChartTempoState() {},
    tuningSemitones() { return 0; },
    audioTempoRate() { return 1; },
    beginLoading() { return () => {}; },
    updateAudioPreviewState() {},
    setStatus(message) { state.status = message; },
    showErrorDialog() { dialogs += 1; }
  });

  await applyAudioPreview({ silentMissingSource: true });

  assert.equal(pickerCalls, 0);
  assert.equal(dialogs, 0);
  assert.match(state.status, /source audio is unavailable/);
});

test("audio preview bundle renders available stems with the same transpose settings", async () => {
  const calls = [];
  const { processAudioPreviewBundle } = loadScript("src/renderer/actions.js", ["processAudioPreviewBundle"], {
    window: {
      chordPilot: {
        processAudio(payload) {
          calls.push(payload);
          return Promise.resolve({
            path: `${payload.audioPath}.preview.wav`,
            url: `file:///${payload.audioPath}.preview.wav`,
            semitones: payload.semitones,
            tempoRate: payload.tempoRate
          });
        }
      }
    }
  });

  const result = await processAudioPreviewBundle("mix.wav", [
    { name: "vocals", path: "vocals.wav", url: "file:///vocals.wav", waveform: [0.2] },
    { name: "drums" }
  ], 3, 1.25);

  assert.deepEqual(plain(calls), [
    { audioPath: "mix.wav", semitones: 3, tempoRate: 1.25 },
    { audioPath: "vocals.wav", semitones: 3, tempoRate: 1.25 }
  ]);
  assert.equal(result.path, "mix.wav.preview.wav");
  assert.deepEqual(plain(result.stems.stems), [{
    name: "vocals",
    path: "vocals.wav.preview.wav",
    url: "file:///vocals.wav.preview.wav",
    waveform: [0.2],
    source_path: "vocals.wav",
    semitones: 3,
    tempoRate: 1.25
  }]);
});

test("audio preview still transposes the mix when a saved stem file is missing", async () => {
  const { processAudioPreviewBundle } = loadScript("src/renderer/actions.js", ["processAudioPreviewBundle"], {
    window: {
      chordPilot: {
        processAudio({ audioPath, semitones, tempoRate }) {
          if (audioPath === "missing-vocals.wav") {
            return Promise.reject(new Error("Choose an audio file before applying audio preview."));
          }
          return Promise.resolve({
            path: `${audioPath}.preview.wav`,
            url: `file:///${audioPath}.preview.wav`,
            semitones,
            tempoRate
          });
        }
      }
    }
  });

  const result = await processAudioPreviewBundle(
    "mix.wav",
    [{ name: "vocals", path: "missing-vocals.wav" }],
    2,
    1
  );

  assert.equal(result.path, "mix.wav.preview.wav");
  assert.equal(result.stems, undefined);
});

test("manual audio preview relinks missing source and retries", async () => {
  const calls = [];
  const state = {
    audio: { path: "missing.wav", url: "file:///missing.wav", name: "Old" },
    chart: { key: "D", detected_key: "C", key_offset: 2, tempo: 120, detected_tempo: 120, bars: [{ chord: "D" }] },
    audioPreview: null,
    audioPreviewBusy: false
  };
  const elements = {
    audioPlayer: { src: "file:///missing.wav", currentTime: 0, paused: true },
    analyzeBtn: { disabled: true },
    loadingText: { textContent: "" }
  };
  let renderedStems = null;
  const { applyAudioPreview } = loadScript("src/renderer/actions.js", ["applyAudioPreview"], {
    StemManifest,
    state,
    elements,
    window: {
      chordPilot: {
        chooseAudio() {
          return Promise.resolve({ path: "linked.wav", url: "file:///linked.wav", name: "Linked" });
        },
        processAudio(payload) {
          calls.push({ audioPath: payload.audioPath, semitones: payload.semitones, tempoRate: payload.tempoRate });
          if (calls.length === 1) {
            return Promise.reject(new Error("Choose an audio file before applying audio preview."));
          }
          return Promise.resolve({ path: "preview.wav", url: "file:///preview.wav", semitones: payload.semitones, tempoRate: payload.tempoRate });
        }
      }
    },
    hasChart() { return true; },
    syncMetaToState() {},
    ensureChartKeyState() {},
    ensureChartTempoState() {},
    tuningSemitones() { return 0; },
    audioTempoRate() { return 1; },
    beginLoading() { return () => {}; },
    updateAudioPreviewState() {},
    setMediaPlaybackRate() {},
    renderStems(stems) { renderedStems = stems; },
    tuningCents() { return 0; },
    formatCents() { return "0 cents"; },
    setStatus(message) { state.status = message; },
    showErrorDialog(error) { state.dialog = error; },
    updateProjectIdentity() {},
    renderSourceInfo() {}
  });

  await applyAudioPreview();

  assert.deepEqual(plain(calls), [
    { audioPath: "missing.wav", semitones: 2, tempoRate: 1 },
    { audioPath: "linked.wav", semitones: 2, tempoRate: 1 }
  ]);
  assert.equal(state.audio.path, "linked.wav");
  assert.equal(state.audioPreview.path, "preview.wav");
  assert.equal(elements.analyzeBtn.disabled, false);
  assert.equal(renderedStems, state.chart.stems);
  assert.equal(state.dialog, undefined);
});

test("apply audio preview keeps transposed stem controls available", async () => {
  const calls = [];
  const state = {
    audio: { path: "mix.wav", url: "file:///mix.wav", name: "Mix" },
    chart: {
      key: "D",
      detected_key: "C",
      key_offset: 2,
      tempo: 120,
      detected_tempo: 120,
      stems: {
        ok: true,
        stems: [
          { name: "vocals", path: "vocals.wav", url: "file:///vocals.wav" },
          { name: "drums", path: "drums.wav", url: "file:///drums.wav" }
        ]
      },
      bars: [{ chord: "D" }]
    },
    audioPreview: null,
    audioPreviewBusy: false
  };
  const elements = {
    audioPlayer: {
      src: "file:///mix.wav",
      currentTime: 8,
      paused: true,
      load() { this.loaded = true; }
    },
    loadingText: { textContent: "" }
  };
  let renderedStems = null;
  const { applyAudioPreview } = loadScript("src/renderer/actions.js", ["applyAudioPreview"], {
    StemManifest,
    state,
    elements,
    window: {
      chordPilot: {
        processAudio(payload) {
          calls.push({ audioPath: payload.audioPath, semitones: payload.semitones, tempoRate: payload.tempoRate });
          return Promise.resolve({
            path: `${payload.audioPath}.preview.wav`,
            url: `file:///${payload.audioPath}.preview.wav`,
            semitones: payload.semitones,
            tempoRate: payload.tempoRate
          });
        }
      }
    },
    hasChart() { return true; },
    syncMetaToState() {},
    ensureChartKeyState() {},
    ensureChartTempoState() {},
    tuningSemitones() { return 0; },
    audioTempoRate() { return 1; },
    beginLoading() { return () => {}; },
    updateAudioPreviewState() {},
    setMediaPlaybackRate() {},
    renderStems(stems) { renderedStems = stems; },
    tuningCents() { return 0; },
    formatCents() { return "0 cents"; },
    setStatus(message) { state.status = message; },
    showErrorDialog(error) { state.dialog = error; }
  });

  await applyAudioPreview();

  assert.deepEqual(plain(calls), [
    { audioPath: "mix.wav", semitones: 2, tempoRate: 1 },
    { audioPath: "vocals.wav", semitones: 2, tempoRate: 1 },
    { audioPath: "drums.wav", semitones: 2, tempoRate: 1 }
  ]);
  assert.equal(elements.audioPlayer.src, "file:///mix.wav.preview.wav");
  assert.equal(elements.audioPlayer.loaded, true);
  assert.equal(renderedStems, state.chart.stems);
  assert.equal(state.audioPreview.stems.stems.length, 2);
  assert.equal(state.audioPreview.stems.stems[0].path, "vocals.wav.preview.wav");
});

test("copying lyrics preserves manual edits and maps matching bars", () => {
  const { copyExistingLyricsToBars } = loadScript("src/renderer/actions.js", ["copyExistingLyricsToBars"], {});
  const target = [{ number: 1 }, { number: 2, lyrics: "new" }, { number: 3 }];
  const source = [{ number: 1, lyrics: "old one", lyrics_source: "manual", lyric_confidence: 0.9 }, { number: 2, lyrics: "old two" }];
  copyExistingLyricsToBars(target, source);
  assert.deepEqual(plain(target), [
    { number: 1, lyrics: "old one", lyrics_source: "manual", lyric_confidence: 0.9 },
    { number: 2, lyrics: "old two", lyrics_source: "" },
    { number: 3 }
  ]);
});

test("isolated accompaniment lanes start muted and replace the combined lane on Solo", () => {
  const state = { stemPlayers: [], soloStem: null, useStemMixPlayback: false, chart: {} };
  const api = loadScript("src/renderer/stems.js", ["createStemPlayers", "isStemAudible", "stemLaneLabel"], {
    state,
    elements: { audioPlayer: { muted: false }, tableStemMixer: null },
    Audio: class FakeAudio { constructor(url) { this.src = url; } pause() {} }
  });
  const ok = api.createStemPlayers({
    ok: true,
    stems: [{ name: "vocals", url: "v.wav" }, { name: "other", url: "o.wav" }],
    extra_stems: [{ name: "guitar", url: "g.wav" }, { name: "piano", url: "p.wav" },
      { name: "other_residual", url: "r.wav" }]
  });
  assert.equal(ok, true);
  assert.equal(state.stemPlayers.length, 5);
  const remaining = state.stemPlayers.find(p => p.stem.name === "other_residual");
  const other = state.stemPlayers.find(p => p.stem.name === "other");
  assert.equal(remaining.isExtra, true);
  assert.equal(remaining.muted, true);
  assert.equal(api.stemLaneLabel(remaining.stem.name), "Remaining accompaniment");
  assert.equal(api.stemLaneLabel(other.stem.name, true), "Other (combined)");
  assert.equal(api.isStemAudible(other), true);
  assert.equal(api.isStemAudible(remaining), false);
  state.soloStem = "other_residual";
  assert.equal(api.isStemAudible(remaining), true);
  assert.equal(api.isStemAudible(other), false);
});

test("audio preview renders optional lanes and retains ready lanes if one render fails", async () => {
  const calls = [];
  const api = loadScript("src/renderer/actions.js", ["audioPreviewStemSources", "processAudioPreviewBundle"], {
    StemManifest,
    state: { chart: { stems: { ok: true, stems: [{ name: "vocals", path: "source-v.wav" }],
      extra_stems: [{ name: "piano", path: "source-p.wav" }, { name: "guitar", path: "source-g.wav" }] } } },
    window: { chordPilot: { async processAudio({ audioPath, semitones, tempoRate }) {
      calls.push({ audioPath, semitones, tempoRate });
      if (audioPath === "source-g.wav") throw new Error("unavailable");
      return { path: `preview-${audioPath}`, url: `file:///preview-${audioPath}`, semitones, tempoRate };
    } } }
  });
  const preview = await api.processAudioPreviewBundle("mix.wav", api.audioPreviewStemSources(), 2, 0.8);
  assert.deepEqual(calls.map(c => c.audioPath), ["mix.wav", "source-v.wav", "source-p.wav", "source-g.wav"]);
  assert.ok(calls.every(c => c.semitones === 2 && c.tempoRate === 0.8));
  assert.deepEqual(plain(preview.stems.stems.map(s => [s.name, s.path])), [
    ["vocals", "preview-source-v.wav"], ["piano", "preview-source-p.wav"]
  ]);
});

test("audio preview does not read unavailable paths retained in a saved stem manifest", async () => {
  const missing = { name: "piano", status: "missing", path: "stale-piano.wav" };
  const removed = { name: "guitar", exists: false, path: "stale-guitar.wav" };
  const stems = { ok: true, stems: [{ name: "other", path: "other.wav" }], extra_stems: [missing, removed] };
  const processed = [];
  const api = loadScript("src/renderer/actions.js", ["audioPreviewStemSources", "processAudioPreviewBundle"], {
    StemManifest,
    state: { chart: { stems } },
    window: { chordPilot: { async processAudio({ audioPath }) {
      processed.push(audioPath);
      return { path: `preview-${audioPath}` };
    } } }
  });

  const result = await api.processAudioPreviewBundle("mix.wav", api.audioPreviewStemSources(), 2, 1);
  assert.deepEqual(processed, ["mix.wav", "other.wav"]);
  assert.deepEqual(plain(result.stems.stems.map(s => s.name)), ["other"]);
  assert.deepEqual(stems.extra_stems, [missing, removed]);
});

test("optional lanes never play unshifted originals under a transformed mix, and solo follows seeking", () => {
  const state = { soloStem: null, stemPlayers: [], useStemMixPlayback: false,
    audioPreview: { stems: { ok: true, stems: [
      { name: "vocals", path: "shifted-v.wav", url: "shifted-v.wav" },
      { name: "piano", path: "shifted-p.wav", url: "shifted-p.wav" },
    ] } } };
  const api = loadScript("src/renderer/stems.js", ["createStemPlayers", "syncStemTimes"], {
    state,
    elements: { audioPlayer: { currentTime: 9, paused: true }, tableStemMixer: null },
    Audio: class FakeAudio { constructor(url) { this.src = url; this.currentTime = 0; } pause() {} }
  });
  assert.equal(api.createStemPlayers({ ok: true, stems: [{ name: "vocals", url: "original-v.wav" }],
    extra_stems: [{ name: "piano", url: "original-p.wav" }, { name: "guitar", url: "original-g.wav" }] }), true);
  assert.deepEqual(plain(state.stemPlayers.map(item => item.audio.src)), ["shifted-v.wav", "shifted-p.wav"]);
  const piano = state.stemPlayers[1];
  assert.equal(piano.muted, true);
  state.soloStem = "piano";
  api.syncStemTimes({ isSeek: true });
  assert.equal(piano.audio.currentTime, 9);
});

test("estimated vocal lane labels explicitly distinguish generated estimates from isolated sources", () => {
  const api=loadScript("src/renderer/stems.js",["stemLaneLabel"]);
  assert.equal(api.stemLaneLabel("vocals_lead",true,"lead_vocal","Karaoke 2 estimate"),"Lead vocal estimate");
  assert.equal(api.stemLaneLabel("vocals_backing",true,"backing_vocal","Karaoke 2 estimate"),"Backing vocals estimate");
  assert.equal(api.stemLaneLabel("vocals_lead",true,"lead_vocal","imported-original"),"Lead vocal");
});

test("transformed preview uses the same first playable vocal row as the original mixer", async () => {
  const rows = [
    { name:"vocals", path:"gone.wav", exists:false },
    { name:"vocals", path:"canonical.wav", url:"canonical.wav" },
    { name:"vocals", path:"duplicate-name.wav", url:"duplicate-name.wav" },
  ];
  const state = { chart:{stems:{ok:true,stems:rows,extra_stems:[
    {name:"vocals_lead", path:"lead.wav",url:"lead.wav"},
    {name:"vocals",path:"extra-duplicate.wav",url:"extra-duplicate.wav"},
  ]}}, stemPlayers:[] };
  const calls=[];
  const action=loadScript("src/renderer/actions.js",["audioPreviewStemSources","processAudioPreviewBundle"],{
    state, StemManifest, window:{chordPilot:{async processAudio({audioPath}) {
      calls.push(audioPath);return {path:"preview-"+audioPath,url:"preview-"+audioPath};
    }}}
  });
  state.audioPreview=await action.processAudioPreviewBundle("mix.wav",action.audioPreviewStemSources(),2,.8);
  const player=loadScript("src/renderer/stems.js",["createStemPlayers"],{
    state,elements:{audioPlayer:{paused:true}},appendLog(){},window:{},Audio:class {constructor(url){this.src=url;}pause(){}},
  });
  assert.equal(player.createStemPlayers(state.chart.stems),true);
  assert.equal(state.stemPlayers.find(p=>p.stem.name==="vocals").audio.src,"preview-canonical.wav");
  assert.deepEqual(calls,["mix.wav","canonical.wav","lead.wav"]);
});

test("a reanalysis that replaces an optional lane cannot play the old transformed file", () => {
  const base={name:"vocals",path:"combined.wav",url:"combined.wav"};
  const updated={name:"vocals_lead",path:"new-lead.wav",url:"new-lead.wav"};
  const state={stemPlayers:[],audioPreview:{stems:{ok:true,stems:[
    {...base,path:"shifted-combined.wav",url:"shifted-combined.wav",source_path:base.path},
    {...updated,path:"shifted-old-lead.wav",url:"shifted-old-lead.wav",source_path:"old-lead.wav"},
  ]}}};
  const player=loadScript("src/renderer/stems.js",["createStemPlayers"],{
    state,elements:{audioPlayer:{paused:true}},appendLog(){},window:{},Audio:class {constructor(url){this.src=url;}pause(){}},
  });
  assert.equal(player.createStemPlayers({ok:true,stems:[base],extra_stems:[updated]}),true);
  assert.deepEqual(plain(state.stemPlayers.map(p=>p.audio.src)),["shifted-combined.wav"]);
  // A changed primary source requires the full transformed mix, not a stale lane.
  assert.equal(player.createStemPlayers({ok:true,stems:[{...base,path:"new-combined.wav"}]}),false);
});

test("successful full reanalysis restores the original media clock from a transformed preview", async () => {
  const original={path:"song.wav",url:"file:///song.wav",name:"song"};
  const state={audio:original,chart:{bars:[]},audioPreview:{tempoRate:.5,url:"file:///preview.wav"}};
  const master={src:"file:///preview.wav",currentTime:8,paused:true};
  const errors=[];
  const noop=()=>{};
  const api=loadScript("src/renderer/actions.js",["analyzeAudio"],{
    state,elements:{audioPlayer:master,analysisModeInput:{value:"fast"}},
    window:{chordPilot:{analyze:async()=>({bars:[{chord:"C"}],tempo:120})}},
    setStatus:noop,clearLog:noop,openEditorPanel:noop,appendLog:noop,addJob:noop,setAnalysisActive:noop,
    collectAnalysisOptions:()=>({}),preserveMelodyAnalysis:noop,ensureChartKeyState:noop,ensureChartTempoState:noop,
    renderMeta:noop,renderBars:noop,renderStems:noop,chartKeyText:()=>"C",finishJob:noop,renderHome:noop,
    applyPlaybackRate:noop,updateAudioPreviewState:noop,showErrorDialog:(...a)=>errors.push(a)
  });
  await api.analyzeAudio();
  assert.deepEqual(errors,[]);
  assert.equal(state.audioPreview,null);
  assert.equal(master.src,original.url);
  assert.equal(master.currentTime,4);
});

test("late preview completion cannot replace another project's media or clear its active preview", async()=>{
  const state={audio:{path:"old.wav",url:"old.wav"},chart:{key_offset:2,bars:[]},audioPreview:null};
  const master={src:"old.wav",currentTime:0,paused:true};
  const pending=[];const errors=[];const noop=()=>{};
  const api=loadScript("src/renderer/actions.js",["applyAudioPreview"],{
    StemManifest,state,elements:{audioPlayer:master},window:{chordPilot:{processAudio:({audioPath})=>new Promise((resolve,reject)=>pending.push({audioPath,resolve,reject}))}},
    hasChart:()=>true,syncMetaToState:noop,ensureChartKeyState:noop,ensureChartTempoState:noop,tuningSemitones:()=>0,audioTempoRate:()=>1,
    beginLoading:()=>noop,updateAudioPreviewState:noop,setStatus:noop,setMediaPlaybackRate:noop,renderStems:noop,tuningCents:()=>0,showErrorDialog:(...a)=>errors.push(a)
  });
  const first=api.applyAudioPreview();
  state.audio={path:"new.wav",url:"new.wav"};state.chart={key_offset:2,bars:[]};state.audioPreview=null;state.audioPreviewBusy=false;master.src="new.wav";
  const second=api.applyAudioPreview();
  pending[0].resolve({path:"old-preview.wav",url:"old-preview.wav",tempoRate:1});
  await first;
  assert.equal(master.src,"new.wav");assert.equal(state.audioPreview,null);assert.equal(state.audioPreviewBusy,true);
  pending[1].resolve({path:"new-preview.wav",url:"new-preview.wav",tempoRate:1});
  await second;
  assert.equal(master.src,"new-preview.wav");assert.equal(state.audioPreviewBusy,false);assert.deepEqual(errors,[]);
});

test("late preview failure after session change cannot relink the new project or show a stale error", async()=>{
  const state={audio:{path:"old.wav",url:"old.wav"},chart:{key_offset:2,bars:[]},audioPreview:null};
  let reject;let relinks=0;const errors=[];const noop=()=>{};
  const api=loadScript("src/renderer/actions.js",["applyAudioPreview"],{
    StemManifest,state,elements:{audioPlayer:{src:"old.wav",currentTime:0,paused:true}},
    window:{chordPilot:{processAudio:()=>new Promise((_resolve,r)=>reject=r),chooseAudio:async()=>{relinks++;return null;}}},
    hasChart:()=>true,syncMetaToState:noop,ensureChartKeyState:noop,ensureChartTempoState:noop,tuningSemitones:()=>0,audioTempoRate:()=>1,
    beginLoading:()=>noop,updateAudioPreviewState:noop,setStatus:noop,showErrorDialog:(...a)=>errors.push(a)
  });
  const old=api.applyAudioPreview();
  state.audio={path:"new.wav",url:"new.wav"};state.chart={key_offset:2,bars:[]};state.audioPreviewBusy=false;
  reject(new Error("Choose an audio file before applying audio preview."));await old;
  assert.equal(relinks,0);assert.deepEqual(errors,[]);assert.equal(state.audio.path,"new.wav");
});

test("audio chooser returning after a project switch cannot relink the new session", async()=>{
  const state={audio:{path:"old.wav",url:"old.wav"},chart:{key_offset:2,bars:[]},audioPreview:null};
  let selected;let signal;const choosing=new Promise(r=>signal=r);const errors=[];const noop=()=>{};
  const api=loadScript("src/renderer/actions.js",["applyAudioPreview"],{
    StemManifest,state,elements:{audioPlayer:{src:"old.wav",paused:true},analyzeBtn:{}},
    window:{chordPilot:{processAudio:async()=>{throw Error("Choose an audio file before applying audio preview.");},chooseAudio:()=>{signal();return new Promise(r=>selected=r);}}},
    hasChart:()=>true,syncMetaToState:noop,ensureChartKeyState:noop,ensureChartTempoState:noop,tuningSemitones:()=>0,audioTempoRate:()=>1,
    beginLoading:()=>noop,updateAudioPreviewState:noop,setStatus:noop,updateProjectIdentity:noop,renderSourceInfo:noop,showErrorDialog:(...a)=>errors.push(a)
  });
  const old=api.applyAudioPreview();await choosing;
  state.audio={path:"new.wav",url:"new.wav"};state.chart={key_offset:2,bars:[]};state.audioPreviewBusy=false;
  selected({path:"old-picked.wav",url:"old-picked.wav"});await old;
  assert.equal(state.audio.path,"new.wav");assert.deepEqual(errors,[]);
});
const noop=()=>{};
test("path-only duplicate cannot supply preview audio to the next playable source",async()=>{
  const rows=[
    {name:"vocals",path:"headless.wav"},
    {name:"vocals",path:"canonical.wav",url:"canonical.wav"},
  ];
  const state={chart:{stems:{ok:true,stems:rows}},stemPlayers:[]};
  const calls=[];
  const a=loadScript("src/renderer/actions.js",["audioPreviewStemSources","processAudioPreviewBundle"],{
    state,StemManifest,window:{chordPilot:{processAudio:async ({audioPath})=>{
      calls.push(audioPath);return {path:"preview-"+audioPath,url:"preview-"+audioPath}
    }}}});
  state.audioPreview=await a.processAudioPreviewBundle("mix.wav",a.audioPreviewStemSources(),2,.8);
  const mixer=loadScript("src/renderer/stems.js",["createStemPlayers"],{
    state,elements:{audioPlayer:{paused:true}},appendLog:noop,window:{},Audio:class{constructor(url){this.src=url}pause(){}}
  });
  assert.equal(mixer.createStemPlayers(state.chart.stems),true);
  assert.equal(state.stemPlayers.find(p=>p.stem.name==="vocals").audio.src,"preview-canonical.wav");
  assert.deepEqual(calls,["mix.wav","canonical.wav"]);
});
test("switch after relink success but before awaited retry cannot process a new project",async()=>{
  const state={audio:{path:"old.wav",url:"old.wav"},chart:{key_offset:2,bars:[]},audioPreview:null};
  const master={src:"old.wav",currentTime:0,paused:true};const calls=[];const errors=[];
  const a=loadScript("src/renderer/actions.js",["applyAudioPreview"],{
    StemManifest,state,elements:{audioPlayer:master,analyzeBtn:{}},
    window:{chordPilot:{
      processAudio:async ({audioPath})=>{calls.push(audioPath);if(audioPath==="old.wav")throw Error("Choose an audio file before applying audio preview.");return {path:"preview-"+audioPath,url:"preview-"+audioPath,tempoRate:1}},
      chooseAudio:async()=>({path:"old-picked.wav",url:"old-picked.wav"})
    }},
    hasChart:()=>true,syncMetaToState:noop,ensureChartKeyState:noop,ensureChartTempoState:noop,tuningSemitones:()=>0,audioTempoRate:()=>1,
    beginLoading:()=>noop,updateAudioPreviewState:noop,setStatus:noop,setMediaPlaybackRate:noop,renderStems:noop,tuningCents:()=>0,
    updateProjectIdentity:()=>Promise.resolve().then(()=>{state.audio={path:"new.wav",url:"new.wav"};state.chart={key_offset:2,bars:[]};state.audioPreview=null;state.audioPreviewBusy=false;master.src="new.wav"}),
    renderSourceInfo:noop,showErrorDialog:(...a)=>errors.push(a)
  });
  await a.applyAudioPreview();
  assert.deepEqual(calls,["old.wav"]);
  assert.equal(state.audio.path,"new.wav");assert.equal(master.src,"new.wav");assert.equal(state.audioPreview,null);assert.deepEqual(errors,[]);
});
test("same-project relink deliberately retries using selected source",async()=>{
  const chart={key_offset:2,bars:[]};const state={audio:{path:"old.wav",url:"old.wav"},chart,audioPreview:null};
  const master={src:"old.wav",currentTime:0,paused:true};const calls=[];const errors=[];
  const a=loadScript("src/renderer/actions.js",["applyAudioPreview"],{
    StemManifest,state,elements:{audioPlayer:master,analyzeBtn:{}},
    window:{chordPilot:{
      processAudio:async ({audioPath})=>{calls.push(audioPath);if(audioPath==="old.wav")throw Error("Choose an audio file before applying audio preview.");return {path:"preview-"+audioPath,url:"preview-"+audioPath,tempoRate:1}},
      chooseAudio:async()=>({path:"selected.wav",url:"selected.wav"})
    }},
    hasChart:()=>true,syncMetaToState:noop,ensureChartKeyState:noop,ensureChartTempoState:noop,tuningSemitones:()=>0,audioTempoRate:()=>1,
    beginLoading:()=>noop,updateAudioPreviewState:noop,setStatus:noop,setMediaPlaybackRate:noop,renderStems:noop,tuningCents:()=>0,
    updateProjectIdentity:noop,renderSourceInfo:noop,showErrorDialog:(...a)=>errors.push(a)
  });
  await a.applyAudioPreview();
  assert.deepEqual(calls,["old.wav","selected.wav"]);assert.equal(state.audio.path,"selected.wav");
  assert.equal(state.chart,chart);assert.equal(master.src,"preview-selected.wav");assert.equal(state.audioPreviewBusy,false);assert.deepEqual(errors,[]);
});
