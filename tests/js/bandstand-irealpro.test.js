const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadScript } = require("./helpers/load-script");

const repoRoot = path.resolve(__dirname, "../..");

test("app replaces in-app iReal chart view with Bandstand default and exposes iReal Pro export", () => {
  const html = fs.readFileSync(path.join(repoRoot, "src/renderer/index.html"), "utf8");
  assert.match(html, /data-chart-format="bandstand"/);
  assert.match(html, /<option value="bandstand" selected>Chord Chart<\/option>/);
  assert.doesNotMatch(html, /data-chart-format="ireal"/);
  assert.doesNotMatch(html, /<option value="ireal"/);
  assert.match(html, /data-export="irealpro"/);

  const stateJs = fs.readFileSync(path.join(repoRoot, "src/renderer/state.js"), "utf8");
  assert.match(stateJs, /chartRenderer:\s*"bandstand"/);
});

test("renderBandstandPreview renders section colour pills, bars, and aligned lyrics", () => {
  const makeEl = (tag) => {
    const el = {
      tagName: tag.toUpperCase(),
      className: "",
      dataset: {},
      style: {},
      children: [],
      textContent: "",
      title: "",
      classList: {
        set: new Set(),
        toggle(c, on) { if (on) this.set.add(c); else this.set.delete(c); },
        add(c) { this.set.add(c); },
        contains(c) { return this.set.has(c); }
      },
      append(...nodes) { this.children.push(...nodes); },
      appendChild(node) { this.children.push(node); return node; },
      addEventListener() {},
      setAttribute() {},
    };
    return el;
  };
  const container = makeEl("div");
  const bars = [
    { start: 0, section: "Intro", chord: "N.C.", lyrics: "" },
    { start: 2, section: "Chorus", chord: "Gm7", lyrics: "California Baby", repeat_start: true, repeat_end: 2 },
  ];
  const { renderBandstandPreview, bandstandSectionTone } = loadScript(
    "src/renderer/bars.js",
    ["renderBandstandPreview", "bandstandSectionTone"],
    {
      state: { chart: { title: "California Baby", tempo: 130, key: "F", bars }, selectedIndex: 1, activeIndex: -1, barsPerLine: 4 },
      elements: {},
      document: { createElement: makeEl },
      hasChart: () => true,
      chartDisplayTitle: () => "California Baby",
      chartKeyText: () => "F",
      formatSeconds: (v) => String(v),
      selectBar() {},
      barChordEvents: (bar) => [{ start: bar.start, end: bar.start + 2, chord: bar.chord }],
      barEndTime: (i) => (i + 1) * 2,
      isShortChartCarry: () => false,
      chordBeatLayout: (_bar, _end, _chart, evs) => ({
        labels: [1, 2, 3, 4],
        anchors: [0, 0.5, 1, 1.5, 2],
        events: (evs || [{ start: 0, end: 2, chord: "Gm7" }]).map((event, eventIndex) => ({
          event, eventIndex, offset: 0, duration: 4, left: 0, width: 100
        }))
      }),
      formatChordDisplay: (s) => s,
    }
  );
  assert.equal(bandstandSectionTone("Intro"), "intro");
  assert.equal(bandstandSectionTone("Pre-Chorus"), "prechorus");
  assert.equal(bandstandSectionTone("Chorus 2"), "chorus");

  renderBandstandPreview(container);
  const sheet = container.children[0];
  assert.equal(sheet.className, "bandstand-chart");
  const pills = sheet.children.filter((n) => n.className === "bandstand-section-pill");
  assert.deepEqual(pills.map((p) => [p.textContent, p.dataset.sectionTone]), [["Intro", "intro"], ["Chorus", "chorus"]]);
  const rows = sheet.children.filter((n) => n.className === "bandstand-row");
  assert.equal(rows.length, 2);
  const chorusMeasure = rows[1].children[0];
  assert.equal(chorusMeasure.className, "bandstand-measure");
  assert.equal(chorusMeasure.dataset.sectionTone, "chorus");
  const body = chorusMeasure.children[1];
  assert.equal(body.children[1].className, "bandstand-lyrics");
  assert.equal(body.children[1].textContent, "California Baby");
});
