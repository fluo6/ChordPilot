const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const {
  createChordPilotServices,
  normalizeYoutubeUrl,
  safeFileName
} = require("../../src/runtime/chordpilot-services");
const { createSessionFiles } = require("../../src/main/session-files");

test("normalizeYoutubeUrl rejects non-http(s) schemes like file:// and javascript://", () => {
  assert.throws(() => normalizeYoutubeUrl("file://youtube.com/C:/Windows/win.ini"), /Only YouTube links/);
  assert.throws(() => normalizeYoutubeUrl("javascript://youtube.com/%0aalert(1)"), /Only YouTube links/);
  assert.throws(() => normalizeYoutubeUrl("ftp://youtube.com/watch?v=abc"), /Only YouTube links/);
  assert.equal(normalizeYoutubeUrl("https://youtu.be/dQw4w9WgXcQ"), "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
});

test("safeFileName sanitizes Windows reserved device names, control chars, trailing dots, and dot-segments", () => {
  assert.equal(safeFileName("CON", "fallback"), "_CON");
  assert.equal(safeFileName("nul.txt", "fallback"), "_nul.txt");
  assert.equal(safeFileName("COM1", "fallback"), "_COM1");
  assert.equal(safeFileName("Song\n\tName...", "fallback"), "Song-Name");
  assert.equal(safeFileName("..", "fallback"), "fallback");
  assert.equal(safeFileName(".", "fallback"), "fallback");
});

test("runBackend handles child.stdin EPIPE/EOF without crashing main process and advances candidates", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-epipe-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wav = path.join(root, "song.wav");
  fs.writeFileSync(wav, Buffer.from("RIFF0000WAVEfmt "));
  let attempt = 0;
  const fakeSpawn = () => {
    attempt += 1;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.write = () => {
      if (attempt === 1) child.stdin.emit("error", Object.assign(new Error("write EOF"), { code: "EOF" }));
    };
    child.stdin.end = () => {
      process.nextTick(() => {
        if (attempt === 1) {
          child.emit("close", 1);
        } else {
          child.stdout.emit("data", Buffer.from(JSON.stringify({ version: 1, analysis: { status: "ok", segments: [] } })));
          child.emit("close", 0);
        }
      });
    };
    return child;
  };
  const services = createChordPilotServices({
    appRoot: root, tempDir: root, coverDir: root, importDir: root, previewDir: root,
    pythonCandidates: [{ command: "broken-py", prefix: [] }, { command: "good-py", prefix: [] }],
    spawnImpl: fakeSpawn
  });
  const res = await services.analyzeStructure({ audioPath: wav, grid: { duration: 4, bars: [{ start: 0 }] } });
  assert.equal(attempt, 2);
  assert.equal(res.version, 1);
});

test("readAudioTags decodes multi-byte UTF-8 safely across chunk boundaries", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-utf8-tags-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const wav = path.join(root, "song.wav");
  fs.writeFileSync(wav, Buffer.from("RIFF0000WAVEfmt "));
  const utf8Line = Buffer.from("title=日本語の曲\n", "utf8");
  const splitAt = utf8Line.indexOf(0xe6) + 1; // split inside 3-byte UTF-8 sequence
  const services = createChordPilotServices({
    appRoot: root, tempDir: root, coverDir: root, importDir: root, previewDir: root,
    ffmpegPath: "fake-ffmpeg",
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      process.nextTick(() => {
        child.stdout.emit("data", utf8Line.subarray(0, splitAt));
        child.stdout.emit("data", utf8Line.subarray(splitAt));
        child.emit("close", 0);
      });
      return child;
    }
  });
  const payload = await services.buildAudioPayload(wav);
  assert.equal(payload.title, "日本語の曲");
});

test("readSessionFile tolerates null in extra_stems and non-string audio.path, and session-files blocks unapproved save path", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cp-sess-hard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessFile = path.join(root, "weird.chordpilot-session.json");
  fs.writeFileSync(sessFile, JSON.stringify({
    app: "ChordPilot",
    version: 1,
    audio: { path: 123, name: "song.wav" },
    chart: { title: "Song", bars: [{ start: 0, chord: "C" }], stems: { ok: true, stems: [], extra_stems: [null] } }
  }));
  const services = createChordPilotServices({ tempDir: root, coverDir: root, importDir: root, previewDir: root });
  const opened = await services.readSessionFile(sessFile);
  assert.equal(opened.session.audio.exists, false);

  // Unapproved options.path must fall back to showSaveDialog instead of overwriting arbitrarily.
  const victim = path.join(root, "victim.txt");
  fs.writeFileSync(victim, "keep-me");
  let dialogCalled = 0;
  const sf = createSessionFiles({
    dialog: {
      showSaveDialog: async () => { dialogCalled += 1; return { canceled: true }; },
      showOpenDialog: async () => ({ canceled: true, filePaths: [] })
    },
    getWindow: () => undefined,
    getServices: () => services,
    preferencesPath: path.join(root, "prefs.json"),
    fallbackFolder: root
  });
  const res = await sf.save({ app: "ChordPilot", version: 1, chart: { title: "X" } }, { path: victim });
  assert.equal(res, null);
  assert.equal(dialogCalled, 1);
  assert.equal(fs.readFileSync(victim, "utf8"), "keep-me");
  // null options must not throw TypeError.
  assert.equal(await sf.save({ app: "ChordPilot", version: 1, chart: { title: "X" } }, null), null);
});

test("main.js configures setWindowOpenHandler, will-navigate, closed cleanup, and activeWindow dialog guards", () => {
  const mainSrc = fs.readFileSync(path.resolve(__dirname, "../../src/main/main.js"), "utf8");
  assert.match(mainSrc, /setWindowOpenHandler/);
  assert.match(mainSrc, /will-navigate/);
  assert.match(mainSrc, /mainWindow\.on\?\.\("closed"/);
  assert.equal(mainSrc.includes("showOpenDialog(mainWindow"), false);
  assert.equal(mainSrc.includes("showSaveDialog(mainWindow"), false);
  assert.equal(mainSrc.includes("showMessageBox(mainWindow"), false);
});
