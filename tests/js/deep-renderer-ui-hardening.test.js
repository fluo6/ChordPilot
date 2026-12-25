const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadRendererScript(relPath, extraContext = {}) {
  const fullPath = path.resolve(__dirname, "../../src/renderer", relPath);
  const code = fs.readFileSync(fullPath, "utf8");
  const context = {
    Math, Number, String, Array, Object, Boolean, Set, Map, JSON, Date, RegExp, Error, Promise,
    parseInt, parseFloat, isNaN, isFinite,
    console,
    ...extraContext
  };
  vm.createContext(context);
  vm.runInContext(code, context, { filename: relPath });
  return context;
}

test("transposeChordText preserves parenthesized qualities and wrapTransposeOffset uses canonical -5..+6", () => {
  const ctx = loadRendererScript("transpose.js", {
    PITCH_NAMES: ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"],
    ENHARMONIC_TO_PITCH: { DB: "C#", EB: "D#", GB: "F#", AB: "G#", BB: "A#" },
    state: {},
    elements: {}
  });

  assert.equal(ctx.transposeChordText("C(add9)", 2), "D(add9)");
  assert.equal(ctx.transposeChordText("C7(b9)", 2), "D7(b9)");
  assert.equal(ctx.transposeChordText("Am7(b5)", 2), "Bm7(b5)");
  assert.equal(ctx.transposeChordText("C(maj7)", 2), "D(maj7)");
  assert.equal(ctx.transposeChordText("C(sus4)", 2), "D(sus4)");
  assert.equal(ctx.transposeChordText("(Am7)", 2), "(Bm7)");
  assert.equal(ctx.transposeChordText("C add9", 2), "D add9");

  assert.equal(ctx.wrapTransposeOffset(7), -5);
  assert.equal(ctx.wrapTransposeOffset(-6), 6);
  assert.equal(ctx.wrapTransposeOffset(6), 6);
  assert.equal(ctx.wrapTransposeOffset(-5), -5);
  assert.equal(ctx.wrapTransposeOffset(7), ctx.keyOffsetBetween("C", "G"));
});

test("prepareChartPrint allows valid numbered scores with non-fatal .numbered-chart-warning notes and blocks .numbered-chart-error", async () => {
  const ctx = loadRendererScript("chart-layout.js", {
    state: {
      chartRenderer: "numbered",
      chart: { title: "Song", key: "C", melody: { ok: true }, bars: [{ start: 0, end: 2, chord: "C" }] }
    },
    elements: {
      chartPreview: {
        clientWidth: 800,
        style: { setProperty() {}, getPropertyValue() { return "700px"; } },
        querySelector: (sel) => (sel === ".numbered-chart-warning" ? { tagName: "DETAILS" } : null),
        querySelectorAll: () => [],
        addEventListener() {}
      }
    },
    document: {
      fonts: { ready: Promise.resolve() },
      getElementById: () => ({ textContent: "" }),
      createElement: () => ({ id: "", textContent: "" }),
      head: { append() {} }
    },
    window: { addEventListener() {} },
    requestAnimationFrame: (fn) => fn(),
    hasChart: () => true,
    numberedChartKey: () => ({ name: "C", minor: false }),
    notationMeter: () => ({ beats: 4, beatValue: 4 }),
    compoundPulseAnchors: () => [],
    beatAnchorsForBar: () => [0, 0.5, 1, 1.5, 2],
    barEndTime: () => 2,
    chordEventsForBar: () => [],
    renderChartPreview() {},
    setCompactChartPrinting() {}
  });

  await assert.doesNotReject(() => ctx.prepareChartPrint());

  ctx.elements.chartPreview.querySelector = (sel) => (sel === ".numbered-chart-error" ? { tagName: "P" } : null);
  await assert.rejects(() => ctx.prepareChartPrint(), /could not be rendered for PDF export/i);
});

test("applySelectedChordCorrection rejects empty chord strings", () => {
  const bar = { chord: "Cmaj7", manual: false, chord_events: [{ start: 0, end: 2, chord: "Cmaj7" }] };
  const ctx = loadRendererScript("bars.js", {
    state: { chart: { duration: 2, bars: [bar], key_offset: 0 }, selectedIndex: 0, selectedChordEventIndex: 0 },
    elements: { audioPlayer: { duration: 2 } },
    hasChart: () => true,
    getSelectedBar: () => bar,
    barChordEvents: (b) => b.chord_events,
    barEndTime: () => 2,
    summarizeChordEvents: (e) => e.map((x) => x.chord).join(" ")
  });

  ctx.applySelectedChordCorrection("chord", "   ");
  assert.equal(bar.chord_events[0].chord, "Cmaj7");
  assert.equal(bar.manual, false);

  ctx.applySelectedChordCorrection("chord", " Dm7 ");
  assert.equal(bar.chord_events[0].chord, "Dm7");
  assert.equal(bar.chord_events[0].manual, true);
});

test("metronome scales audioPlayer.currentTime and playbackRate by audioPreview.tempoRate", () => {
  const scheduled = [];
  class FakeAudioContext {
    constructor() { this.currentTime = 10; this.state = "running"; }
    createOscillator() {
      return {
        type: "",
        frequency: { setValueAtTime() {} },
        connect() {},
        start(t) { scheduled.push(t); },
        stop() {}
      };
    }
    createGain() {
      return {
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} },
        connect() {}
      };
    }
    get destination() { return {}; }
  }
  const ctx = loadRendererScript("metronome.js", {
    state: {
      metronomeEnabled: true,
      metronomeRate: "beat",
      metronomeVolume: 0.8,
      masterVolume: 1,
      playbackRate: 1,
      audioPreview: { tempoRate: 0.5 },
      chart: { duration: 20, tempo: 120, time_signature: "4/4", beat_times: [1.0, 1.5, 2.0, 2.5, 3.0], bars: [] }
    },
    elements: {
      audioPlayer: { paused: false, currentTime: 2.0, playbackRate: 1 }
    },
    setStatus() {},
    window: { AudioContext: FakeAudioContext }
  });

  ctx.scheduleMetronomeTicks();
  // At preview currentTime=2.0 with tempoRate=0.5, chart time is 1.0s.
  // Tick at chart 1.0s schedules at context.currentTime + 0.0 = 10.0s,
  // tick at chart 1.5s is +0.5 chart seconds / 0.5 effectiveRate = +1.0 wall seconds (11.0s) outside 0.16s lookahead!
  assert.ok(scheduled.length >= 1);
  assert.ok(Math.abs(scheduled[0] - 10.0) < 0.01, `expected tick near 10.0, got ${scheduled[0]}`);
});

test("tooltipTargetFrom clears dataset.tooltip when title attribute is empty", () => {
  const ctx = loadRendererScript("shell.js", {
    state: {},
    elements: {},
    document: { addEventListener() {} },
    window: { addEventListener() {} }
  });
  const el = {
    disabled: false,
    tagName: "BUTTON",
    textContent: "Key",
    dataset: { tooltip: "Old hint" },
    attrs: { title: "" },
    closest() { return this; },
    hasAttribute(name) { return Object.prototype.hasOwnProperty.call(this.attrs, name); },
    getAttribute(name) { return this.attrs[name] ?? null; },
    removeAttribute(name) { delete this.attrs[name]; },
    setAttribute(name, value) { this.attrs[name] = value; }
  };
  assert.equal(ctx.tooltipTargetFrom(el), null);
  assert.equal(el.dataset.tooltip, undefined);
  assert.equal(el.hasAttribute("title"), false);
});

test("keyboard +/- does not fall back to timeline zoom when a chart is loaded", () => {
  let zoomCalls = 0;
  let keyCalls = 0;
  const ctx = loadRendererScript("keyboard.js", {
    state: { currentView: "song", editorPanel: "analysis", loadingCount: 0, timelineZoom: 1, chart: { bars: [{ start: 0, chord: "C" }] } },
    elements: {},
    hasChart: () => true,
    changeKeyWithAudioPreview: (fn) => { keyCalls += 1; fn(); return false; },
    changeChartKey: () => false,
    setTimelineZoom: () => { zoomCalls += 1; },
    document: { activeElement: null, querySelector: () => null }
  });
  ctx.handleKeyboardShortcut({ key: "+", code: "Equal", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, target: {}, preventDefault() {} });
  ctx.handleKeyboardShortcut({ key: "-", code: "Minus", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, target: {}, preventDefault() {} });
  assert.equal(keyCalls, 2);
  assert.equal(zoomCalls, 0);
});

test("prototypeStudyBarRange returns em-dash when selection is outside chart bars", () => {
  const fullCode = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/prototype-workspace.js"), "utf8");
  const withoutBootstrap = fullCode.replace(/\(function initializePrototypeWorkspace[\s\S]*$/, "");
  const ctx = {
    Math, Number, String, Array, Object, Boolean, Set, Map, JSON,
    state: { chart: { bars: [{ start: 1, end: 3 }] } },
    elements: {},
    barEndTime: () => 3
  };
  vm.createContext(ctx);
  vm.runInContext(withoutBootstrap, ctx);
  assert.equal(ctx.prototypeStudyBarRange(0, 0.5), "—");
  assert.equal(ctx.prototypeStudyBarRange(1, 2.5), "1–1");
});
