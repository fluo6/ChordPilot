const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { loadScript, plain } = require("./helpers/load-script");
const { createStorage } = require("../../src/web/storage");

test("resetTranscriptionCorrection deep-clones bar summary objects so later transpose does not double-shift", () => {
  const PITCH_NAMES = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"];
  const { transposeChordText, transposeChordChoice, transposeBarChordFields } = loadScript("src/renderer/transpose.js",
    ["transposeChordText", "transposeChordChoice", "transposeBarChordFields"], { state: {}, PITCH_NAMES, ENHARMONIC_TO_PITCH: {} });
  const { resetTranscriptionCorrection } = loadScript("src/renderer/transcription-review.js",
    ["resetTranscriptionCorrection"], { transposeBarChordFields });
  const detected = [{ start: 0, end: 2, chord: "C", alternatives: [{ chord: "Am", score: 0.7 }], debug: { chosen_chord: "C" } }];
  const bar = {
    start: 0, chord: "G", chord_events: [{ start: 0, end: 2, chord: "G" }],
    transcription_review: { chords: { detected, capture_offset: 0, capture_bounds: [0, 2] } }
  };
  resetTranscriptionCorrection({ key_offset: 0 }, bar, 2, "chords");
  assert.notEqual(bar.alternatives, bar.chord_events[0].alternatives);
  assert.notEqual(bar.debug, bar.chord_events[0].debug);
  transposeBarChordFields(bar, 2);
  assert.equal(bar.alternatives[0].chord, "Bm");
  assert.equal(bar.chord_events[0].alternatives[0].chord, "Bm");
  assert.equal(bar.debug.chosen_chord, "D");
});

test("handleKeyboardShortcut blocks shortcuts when a modal dialog is open even if focus is on body", () => {
  let played = 0;
  const { handleKeyboardShortcut } = loadScript("src/renderer/keyboard.js", ["handleKeyboardShortcut"], {
    document: { querySelector: sel => sel === "dialog[open]" ? {} : null },
    state: { currentView: "song", editorPanel: "analysis", loadingCount: 0 },
    elements: { audioPlayer: { paused: true, play() { played++; } } },
    togglePlayback() { played++; }
  });
  handleKeyboardShortcut({ target: { tagName: "BODY" }, code: "Space", key: " ", preventDefault() {} });
  assert.equal(played, 0);
});

test("createInput ignores Enter during IME composition", () => {
  let blurred = false, listeners = {};
  const input = {
    value: "主", setAttribute() {},
    addEventListener(type, cb) { listeners[type] = cb; },
    blur() { blurred = true; }
  };
  const { createInput } = loadScript("src/renderer/shell.js", ["createInput"], {
    document: { createElement: () => input }
  });
  createInput("主", () => {});
  listeners.keydown({ key: "Enter", isComposing: true, preventDefault() { throw Error("should not prevent"); } });
  assert.equal(blurred, false);
});

test("key parsing rejects uppercase B as accidental and spells flat minor keys cleanly", () => {
  const { chordDisplayPitch, formatChordDisplayParts } = loadScript("src/renderer/chord-display.js",
    ["chordDisplayPitch", "formatChordDisplayParts"], { state: {} });
  const { numberedChartKey } = loadScript("src/renderer/numbered-chart.js", ["numberedChartKey"], { chordDisplayPitch });
  const { keyOffsetBetween, transposeChordText } = loadScript("src/renderer/transpose.js",
    ["keyOffsetBetween", "transposeChordText"], { state: {} });
  assert.equal(numberedChartKey({ key: "EB" }), null);
  assert.equal(numberedChartKey({ key: "G Minor" }).name, "Bb");
  assert.equal(numberedChartKey({ key: "C Minor" }).name, "Eb");
  assert.equal(numberedChartKey({ key: "F Minor" }).name, "Ab");
  assert.equal(keyOffsetBetween("C", "EB"), 0);
  assert.equal(transposeChordText("Db", 0.5), "Db");
  assert.equal(formatChordDisplayParts("C", "EB", { style: "text", roots: "tonic" }).root, "C");
});

test("displayChordSymbol and irealChordParts keep unsupported CM7b5 untouched and handle CMin7 / C-9 / CMadd9", () => {
  const { formatChordDisplay } = loadScript("src/renderer/chord-display.js", ["formatChordDisplay"], { state: {} });
  const { displayChordSymbol, irealChordParts } = loadScript("src/renderer/bars.js",
    ["displayChordSymbol", "irealChordParts"], { elements: {}, state: {}, formatChordDisplay });
  assert.equal(displayChordSymbol("CM7b5", false), "CM7b5");
  assert.equal(displayChordSymbol("C-9", true), "Cm7");
  assert.equal(displayChordSymbol("CMadd9", true), "C");
  assert.equal(displayChordSymbol(" D♭maj9", true), "D♭maj7");
  assert.deepEqual(plain(irealChordParts("CM7b5")), { root: "C", quality: "", extension: "M7b5", bass: "" });
  assert.deepEqual(plain(irealChordParts("CMin7")), { root: "C", quality: "-", extension: "7", bass: "" });
});

test("bassFingerings never drops valid double-stop notes to null in >32-note collision-free components", () => {
  const BassTuning = require("../../src/renderer/bass-tuning");
  const { bassFingerings } = loadScript("src/renderer/bass-view.js", ["bassFingerings"], { BassTuning });
  const input = [
    { midi: 57, start: 0, end: 1 },
    { midi: 46, start: 1, end: 40 },
    { midi: 67, start: 1, end: 2 },
    ...Array.from({ length: 31 }, (_, k) => ({ midi: 53, start: 2 + k, end: 3 + k }))
  ];
  const planned = bassFingerings(input, 4);
  assert.equal(planned.every(n => Boolean(n.position)), true);
});

test("safeSessionStem strips invalid extension/kind, drops raw string stems, sanitizes audioPreview, and preserves empty names", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-safe-stem-"));
  try {
    const storage = createStorage({ root: dir });
    await storage.initialize();
    const saved = await storage.saveSession({
      app: "ChordPilot", version: 1,
      audio: { title: "My Song", name: "" },
      audioPreview: { id: "C:\\private\\p.wav", name: "C:\\private\\p.wav" },
      chart: {
        title: "T", duration: 2, bars: [{ start: 0, chord: "C" }],
        stems: {
          ok: true,
          stems: [
            "C:\\private\\raw-string.wav",
            { id: "11111111-1111-4111-8111-111111111111", name: "bass", extension: "C:\\private\\x.wav", kind: "C:\\private\\y" }
          ]
        }
      }
    });
    const raw = JSON.stringify(saved.session);
    assert.doesNotMatch(raw, /private/i);
    assert.equal(saved.session.chart.stems.stems.length, 1);
    assert.equal(saved.session.chart.stems.stems[0].extension, undefined);
    assert.equal(saved.session.chart.stems.stems[0].kind, undefined);
    assert.notEqual(saved.session.audio.name, "stem");
    const hydrated = storage.hydrateSession({
      app: "ChordPilot", version: 1,
      audio: { title: "My Song", name: "" },
      audioPreview: { id: "C:\\private\\p.wav", name: "C:\\private\\p.wav" }
    });
    assert.doesNotMatch(JSON.stringify(hydrated), /private/i);
    assert.notEqual(hydrated.audio.name, "stem");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("cancelled Passage Lab range drag does not swallow the next waveform click", () => {
  let rendered = 0;
  const state = {
    currentView: "song", editorPanel: "study", audio: { path: "a.wav" },
    study: { draft: { start: 1, end: 2, sources: ["full_mix"] }, dirty: false, wavePanned: false, selectionAnchor: null, selectMode: true }
  };
  const body = {
    classList: { add() {}, remove() {} },
    getBoundingClientRect: () => ({ left: 0, width: 100 }),
    setPointerCapture() {}, releasePointerCapture() {}, hasPointerCapture: () => true
  };
  const { startStudyWaveDrag, moveStudyWaveDrag, finishStudyWaveDrag, handleStudyRangeClick } = loadScript("src/renderer/study.js",
    ["startStudyWaveDrag", "moveStudyWaveDrag", "finishStudyWaveDrag", "handleStudyRangeClick"], {
      state, elements: { audioPlayer: { duration: 10 } },
      studyRangeError: () => "", setStudyRange(s, e) { state.study.draft.start = s; state.study.draft.end = e; },
      advanceStudySelection: (_anchor, time) => ({ anchor: time, start: null, end: null }),
      setStatus() {}, setStudyMessage() {},
      renderStudy() { rendered++; }
    });
  state.study.selectMode = false;
  startStudyWaveDrag({ button: 0, pointerId: 1, clientX: 10, target: { dataset: { studyBoundary: "start" }, closest: () => null }, preventDefault() {} }, body, { scrollLeft: 0, scrollWidth: 100, clientWidth: 100 }, 10);
  moveStudyWaveDrag({ pointerId: 1, clientX: 25, preventDefault() {} });
  finishStudyWaveDrag({ type: "pointercancel", pointerId: 1 });
  assert.equal(state.study.draft.start, 1);
  state.study.selectMode = true;
  let clicked = false;
  handleStudyRangeClick({ clientX: 50, target: {}, preventDefault() { clicked = true; }, stopImmediatePropagation() {} }, body, 10, false);
  assert.equal(clicked, true);
  assert.equal(state.study.selectionAnchor, 5);
});
