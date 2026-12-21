const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./helpers/load-script");
const noop = () => {};

for (const [rate, expected] of [[.8, 10], [1.25, 15.625], [null, 12.5]]) {
  test("saving the original source cursor at rendered tempo " + rate, () => {
    const state = {audio: {path: "original.wav"}, chart: {bars: []},
      playbackRate: .5, audioPreview: rate ? {tempoRate: rate} : null};
    const api = loadScript("src/renderer/actions.js", ["buildSessionPayload"], {state,
      elements: {audioPlayer: {currentTime: 12.5}, analysisModeInput: {value: "fast"}},
      syncMetaToState: noop, studyCopy: x => x, collectAnalysisOptions: () => ({}),
      chartBarsPerLine: () => 4, spreadsheetChartSettings: noop, melodyNotationSettings: noop});
    const session = api.buildSessionPayload();
    assert.equal(session.ui.currentTime, expected);
    assert.equal(session.ui.playbackRate, .5);
    assert.equal(session.audio.path, "original.wav");
  });
}
