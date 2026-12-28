const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./helpers/load-script");

function parseSvgStub(html) {
  const svgMatch = /<svg\b([^>]*)>([\s\S]*?)<\/svg>/i.exec(html || "");
  if (!svgMatch) return null;
  const parseAttrs = raw => {
    const attrs = new Map();
    for (const m of raw.matchAll(/([a-zA-Z0-9_-]+)="([^"]*)"/g)) attrs.set(m[1], m[2]);
    return attrs;
  };
  const svg = makeEl("svg", parseAttrs(svgMatch[1]));
  for (const m of svgMatch[2].matchAll(/<(text|rect|g)\b([^>]*)>([\s\S]*?)<\/\1>/gi)) {
    const child = makeEl(m[1].toLowerCase(), parseAttrs(m[2]));
    child.textContent = m[3];
    svg.append(child);
  }
  return svg;
}

function makeEl(tag, initialAttrs = new Map()) {
  let inner = "";
  const el = {
    tagName: tag.toUpperCase(),
    className: "",
    style: { setProperty(k, v) { this[k] = v; }, getPropertyValue(k) { return this[k] || ""; } },
    dataset: {},
    attrs: new Map(initialAttrs),
    children: [],
    parentNode: null,
    textContent: "",
    clientWidth: 1480,
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; },
    hasAttribute(k) { return this.attrs.has(k); },
    addEventListener() {},
    getContext() { return { measureText: s => ({ width: s.length * 10 }) }; },
    classList: {
      add(...names) { const set = new Set(el.className.split(/\s+/).filter(Boolean)); names.forEach(n => set.add(n)); el.className = [...set].join(" "); },
      contains(n) { return el.className.split(/\s+/).includes(n); },
      toggle(n, v) { const set = new Set(el.className.split(/\s+/).filter(Boolean)); v ? set.add(n) : set.delete(n); el.className = [...set].join(" "); }
    },
    matches(sel) {
      return sel.split(",").some(part => {
        const cls = part.trim().replace(/^\./, "");
        return el.className.split(/\s+/).includes(cls);
      });
    },
    append(...nodes) {
      for (const n of nodes) {
        if (!n) continue;
        if (n._fragment) { this.append(...n.children); n.children = []; continue; }
        n.parentNode = this;
        this.children.push(n);
      }
    },
    replaceChildren(...nodes) { this.children.forEach(c => { c.parentNode = null; }); this.children = []; this.append(...nodes); },
    after(node) { if (!this.parentNode) return; const i = this.parentNode.children.indexOf(this); node.parentNode = this.parentNode; this.parentNode.children.splice(i + 1, 0, node); },
    remove() { if (!this.parentNode) return; const i = this.parentNode.children.indexOf(this); if (i >= 0) this.parentNode.children.splice(i, 1); this.parentNode = null; },
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
    querySelectorAll(sel) {
      const out = [];
      const visit = node => {
        for (const c of node.children) {
          const hit = sel === "svg" ? c.tagName === "SVG"
            : sel === "g.at" ? c.tagName === "G" && c.classList.contains("at")
            : c.matches(sel);
          if (hit) out.push(c);
          visit(c);
        }
      };
      visit(this);
      return out;
    },
    get innerHTML() { return inner; },
    set innerHTML(v) {
      inner = String(v);
      this.children = [];
      const svg = parseSvgStub(inner);
      if (svg) this.append(svg);
    }
  };
  return el;
}

async function runPrintCase({ containerWidth = 1480, systems, partials, annotations = [] }) {
  const preview = makeEl("div");
  preview.clientWidth = containerWidth;
  const pageStyle = { textContent: "" };
  const doc = {
    baseURI: "file:///app/src/renderer/index.html",
    head: { append() {} },
    fonts: { ready: Promise.resolve() },
    createElement: tag => makeEl(tag),
    createDocumentFragment: () => ({ _fragment: true, children: [], append(...n) { this.children.push(...n); } }),
    createTextNode: t => ({ textContent: String(t) }),
    getElementById: id => (id === "chartPageSize" ? pageStyle : null)
  };
  const win = {};
  const bars = systems.flatMap(s => s.bars);
  const measures = bars.map((b, i) => ({
    number: i + 1, start: i * 2, end: (i + 1) * 2, section: i === 0 ? "Intro" : "", sectionId: i === 0 ? "s1" : "s1",
    bar: { start: i * 2 }, notes: [], chords: [], reviewIssues: [],
    model: { beats: 4, beatValue: 4, unitDenominator: 16, anchors: [i * 2, (i + 1) * 2], events: [], diagnostics: [] }
  }));
  const chart = { title: "Print bounds check", duration: bars.length * 2, tempo: 120, key: "C", time_signature: "4/4", bars: measures.map(m => m.bar) };
  const fixture = { kind: "bass", strings: 4, key: "C", keyLabel: "C", mode: "both", tempo: 120, title: chart.title, chart, measures };
  const converted = {
    score: {}, diagnostics: [], effectiveMode: "both",
    audit: bars.map((_, i) => ({ bar: i, beat: { absolutePlaybackStart: i * 3840, playbackDuration: 3840 }, source: { sourceIndex: null, instruments: [] } })),
    annotations
  };
  const alphaTab = {
    LayoutMode: { Parchment: 1 }, TabRhythmMode: { ShowWithBars: 1 }, NotationElement: {},
    model: { Font: function Font() {} },
    Settings: function Settings() {
      this.core = {};
      this.display = { resources: { smuflFontFamilyName: "Bravura", engravingSettings: {}, mainGlyphColor: "#000", secondaryGlyphColor: "#666" } };
      this.player = {};
      this.notation = { elements: new Map() };
    },
    AlphaTabApi: function AlphaTabApi(_el, settings) {
      this.settings = settings;
      this.container = { width: containerWidth };
      this.canvasElement = { element: { className: "at-surface" } };
      this.boundsLookup = {
        staffSystems: systems,
        findMasterBarByIndex: i => bars.find(b => b.index === i),
        findBeat: () => null,
        findBeats: () => []
      };
      const handlers = { pre: [], partial: [], post: [], err: [] };
      this.renderer = {
        preRender: { on: fn => handlers.pre.push(fn) },
        partialRenderFinished: { on: fn => handlers.partial.push(fn) }
      };
      this.postRenderFinished = { on: fn => handlers.post.push(fn) };
      this.error = { on: fn => handlers.err.push(fn) };
      this.destroy = () => {};
      this.renderScore = () => {
        handlers.pre.forEach(fn => fn());
        partials.forEach(p => handlers.partial.forEach(fn => fn(p)));
        handlers.post.forEach(fn => fn());
      };
    }
  };
  const state = { chart, audio: { title: "test" }, bassNotationMode: "both", chartRenderer: "bass", selectedIndex: 0, activeIndex: 0, chartAutoFollow: false, barsPerLine: 4 };
  const globals = {
    window: win, document: doc, state, alphaTab,
    elements: { chartPreview: preview, audioPlayer: { paused: true, currentTime: 0 } },
    ResizeObserver: function ResizeObserver() { this.observe = () => {}; this.disconnect = () => {}; },
    requestAnimationFrame: fn => fn(),
    hasChart: () => true, renderChartPreview() {}, finishChartLayout() {}, registerChartPlayback() {},
    chartBarsPerLine: () => 4, bassNotationDiagnostics: () => null,
    BassTuning: { configFor: () => ({ label: "E-A-D-G" }), rangeLabel: () => "E1-G4" },
    AlphaTabScore: { buildFixture: () => fixture, createScore: () => converted, timeToTick: (_f, t) => t * 1920, activeEntryAtTick: () => null },
    appendIrealChord: (label, text) => { const s = makeEl("span"); s.textContent = text; label.append(s); },
    displayChordSymbol: s => s,
    chartPlaybackTime: 0, chartPlaybackIndex: 0, chartFollowSuspendedUntil: 0
  };
  loadScript("src/renderer/alphatab-renderer.js", [], globals);
  const layout = loadScript("src/renderer/chart-layout.js", ["prepareChartPrint"], {
    ...globals, prepareAlphaTabPrint: win.prepareAlphaTabPrint
  });
  layout.context.finishChartLayout = () => {};
  await layout.prepareChartPrint();
  const printEl = preview.querySelector(".alpha-chart-print");
  return { paper: pageStyle.textContent, paperWidth: preview.style.getPropertyValue("--chart-paper-width"), chunks: printEl.children };
}

test("short sparse alphaTab score on a wide window selects A4 portrait and centers attribution", async () => {
  const res = await runPrintCase({
    containerWidth: 1480,
    systems: [{
      realBounds: { x: 8, y: 0, w: 417.6, h: 185.9 },
      visualBounds: { x: 4.8, y: 25.8, w: 420.8, h: 160 },
      bars: [0, 1, 2, 3].map(i => ({ index: i, realBounds: { x: 8 + i * 104, y: 0, w: 104, h: 185.9 } }))
    }],
    partials: [
      { id: 0, x: 0, y: 0, width: 1480.7, height: 185.9, renderResult: '<svg width="1480px" height="185px"><rect x="10" y="80" width="120" height="1"></rect></svg>' },
      { id: 1, x: 0, y: 185.9, width: 826.3, height: 7.8, renderResult: '<svg width="826px" height="7px"><text x="740.35" y="0" text-anchor="middle">rendered by alphaTab</text></svg>' }
    ]
  });
  assert.match(res.paper, /size: 210mm 297mm/);
  assert.equal(res.paperWidth, "700px");
  assert.equal(res.chunks[0].style.width, "428px");
  assert.equal(res.chunks[0].querySelector("svg").getAttribute("width"), "428px");
  assert.equal(res.chunks[1].style.width, "700px");
  assert.equal(res.chunks[1].querySelector("svg").getAttribute("width"), "700px");
  assert.equal(res.chunks[1].querySelector("svg").children[0].getAttribute("x"), "350");
});

test("dense alphaTab score preserves A3 landscape width and glyph scale", async () => {
  const res = await runPrintCase({
    containerWidth: 1480,
    systems: [{
      realBounds: { x: 8, y: 0, w: 1472.7, h: 203.45 },
      visualBounds: { x: 4.8, y: 30, w: 1475.9, h: 173 },
      bars: [0, 1, 2, 3].map(i => ({ index: i, realBounds: { x: 8 + i * 368, y: 0, w: 368, h: 203.45 } }))
    }],
    partials: [
      { id: 0, x: 0, y: 0, width: 1480.7, height: 203.45, renderResult: '<svg width="1480px" height="203px"><rect x="10" y="80" width="1460" height="1"></rect></svg>' },
      { id: 1, x: 0, y: 203.45, width: 826.3, height: 7.8, renderResult: '<svg width="826px" height="7px"><text x="740.35" y="0" text-anchor="middle">rendered by alphaTab</text></svg>' }
    ]
  });
  assert.match(res.paper, /size: 420mm 297mm/);
  assert.equal(res.chunks[0].style.width, "1480.7px");
  assert.equal(res.chunks[1].querySelector("svg").children[0].getAttribute("x"), "740.5");
});

test("medium-width alphaTab score selects A4 landscape rather than A3 or clipping", async () => {
  const res = await runPrintCase({
    containerWidth: 1480,
    systems: [{
      realBounds: { x: 8, y: 0, w: 840, h: 190 },
      visualBounds: { x: 8, y: 20, w: 840, h: 170 },
      bars: [0, 1, 2, 3].map(i => ({ index: i, realBounds: { x: 8 + i * 210, y: 0, w: 210, h: 190 } }))
    }],
    partials: [
      { id: 0, x: 0, y: 0, width: 1480.7, height: 190, renderResult: '<svg width="1480px" height="190px"><rect x="10" y="80" width="830" height="1"></rect></svg>' },
      { id: 1, x: 0, y: 190, width: 826.3, height: 7.8, renderResult: '<svg width="826px" height="7px"><text x="740.35" y="0" text-anchor="middle">rendered by alphaTab</text></svg>' }
    ]
  });
  assert.match(res.paper, /size: 297mm 210mm/);
  assert.equal(res.paperWidth, "850px");
  assert.equal(res.chunks[0].style.width, "850px");
  assert.equal(res.chunks[1].querySelector("svg").children[0].getAttribute("x"), "425");
});

test("overhanging chord overlay is included in print width without clipping", async () => {
  const res = await runPrintCase({
    containerWidth: 1480,
    systems: [{
      realBounds: { x: 8, y: 0, w: 690, h: 185 },
      visualBounds: { x: 8, y: 20, w: 690, h: 165 },
      bars: [{ index: 0, realBounds: { x: 8, y: 0, w: 600, h: 185 } }, { index: 1, realBounds: { x: 608, y: 0, w: 90, h: 185 } }]
    }],
    partials: [
      { id: 0, x: 0, y: 0, width: 1480.7, height: 185, renderResult: '<svg width="1480px" height="185px"><rect x="10" y="80" width="680" height="1"></rect></svg>' }
    ],
    annotations: [{ bar: 1, start: 2, chord: "C#maj13(#11)/G#" }]
  });
  // Bar 1 starts at x=608; chord width ~151px -> right edge ~759px -> A4 landscape (297x210), not A4 portrait!
  assert.match(res.paper, /size: 297mm 210mm/);
  assert.ok(parseFloat(res.paperWidth) >= 759);
});

test("attribution footer keeps full centered width even when its y overlaps the final short staff system", async () => {
  const res = await runPrintCase({
    containerWidth: 1480,
    systems: [
      {
        realBounds: { x: 8, y: 0, w: 1472.7, h: 190 },
        visualBounds: { x: 8, y: 20, w: 1472.7, h: 170 },
        bars: [0, 1, 2, 3].map(i => ({ index: i, realBounds: { x: 8 + i * 368, y: 0, w: 368, h: 190 } }))
      },
      {
        realBounds: { x: 8, y: 190, w: 100, h: 196 },
        visualBounds: { x: 8, y: 210, w: 100, h: 176 },
        bars: [{ index: 4, realBounds: { x: 8, y: 190, w: 100, h: 196 } }]
      }
    ],
    partials: [
      { id: 0, x: 0, y: 0, width: 1480.7, height: 190, renderResult: '<svg width="1480px" height="190px"><rect x="10" y="80" width="1460" height="1"></rect></svg>' },
      { id: 1, x: 0, y: 190, width: 1480.7, height: 195, renderResult: '<svg width="1480px" height="195px"><rect x="10" y="80" width="90" height="1"></rect></svg>' },
      { id: 2, x: 0, y: 384, width: 826.3, height: 7.8, renderResult: '<svg width="826px" height="7px"><text x="740.35" y="0" text-anchor="middle">rendered by alphaTab</text></svg>' }
    ]
  });
  assert.match(res.paper, /size: 420mm 297mm/);
  assert.equal(res.chunks[1].style.width, "110px");
  assert.equal(res.chunks[2].style.width, "1481px");
  assert.equal(res.chunks[2].querySelector("svg").getAttribute("width"), "1481px");
  assert.equal(res.chunks[2].querySelector("svg").children[0].getAttribute("x"), "740.5");
});
