const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { EventEmitter } = require("node:events");
const { createChordPilotServices } = require("../../src/runtime/chordpilot-services");

test("syncPrototypeResumePlayback respects unlinkedSourceTime, preview tempoRate, and disabled unlinked play button", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../../src/renderer/prototype-workspace.js"), "utf8")
    .split("(function initializePrototypeWorkspace(){")[0];
  const button = { disabled: false, attrs: {}, replaceChildren() {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const timeEl = { textContent: "" };
  const progress = { max: 0, value: 0 };
  const state = {
    audio: { path: "song.wav", exists: false },
    unlinkedSourceTime: 129.68,
    audioPreview: null
  };
  const audioPlayer = { paused: true, duration: NaN, currentTime: 0 };
  const ctx = vm.createContext({
    state,
    elements: { audioPlayer },
    document: {
      getElementById: id => ({ prototypeResumePlay: button, prototypeResumeTime: timeEl, prototypeResumeProgress: progress }[id]),
      createElementNS: () => ({ dataset: {}, setAttribute() {}, append() {} })
    },
    prototypeIcon: () => ({}),
    getChartDuration: () => 240,
    formatTimelineTransportTime: s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}.0`
  });
  vm.runInContext(source, ctx);
  ctx.syncPrototypeResumePlayback();
  assert.equal(button.disabled, true);
  assert.equal(timeEl.textContent, "2:09 / 4:00");
  assert.equal(progress.value, 129.68);
  assert.equal(progress.max, 240);

  state.audio.exists = true;
  state.unlinkedSourceTime = null;
  state.audioPreview = { tempoRate: 0.5 };
  audioPlayer.paused = false;
  audioPlayer.duration = 200;
  audioPlayer.currentTime = 60;
  ctx.syncPrototypeResumePlayback();
  assert.equal(button.disabled, false);
  assert.equal(timeEl.textContent, "0:30 / 1:40");
  assert.equal(progress.value, 30);
});

test("desktop lookupAudioMetadata rejects malformed MusicBrainz release/recording IDs for coverUrl and metadataUrl", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cp-mb-"));
  try {
    const mockGet = (_url, _opts, cb) => {
      const res = new EventEmitter();
      res.statusCode = 200;
      res.setEncoding = () => {};
      cb(res);
      res.emit("data", JSON.stringify({
        recordings: [{
          id: "../bad?x=1",
          title: "Test",
          score: 100,
          releases: [{ id: "../evil#frag", title: "Album", date: "2020-01-01" }]
        }]
      }));
      res.emit("end");
      return new EventEmitter();
    };
    const services = createChordPilotServices({
      tempDir: path.join(dir, "tmp"), coverDir: path.join(dir, "cov"),
      importDir: path.join(dir, "imp"), previewDir: path.join(dir, "prv"),
      httpsGet: mockGet
    });
    const meta = await services.lookupAudioMetadata({ title: "Test", artist: "Artist" });
    assert.equal(meta.coverUrl, "");
    assert.equal(meta.metadataUrl, "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
