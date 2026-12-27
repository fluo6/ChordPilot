const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const { createChordPilotServices, buildAudioPreviewFilter, normalizeYoutubeUrl } = require("../../src/runtime/chordpilot-services");

test('structure refresh invokes only its backend command with source-time grid data',async t=>{
  let args,input;const {root,services}=makeServices(t,{pythonCandidates:[{command:'python'}],spawnImpl(command,value){args=value;const child=fakeChild({stdout:JSON.stringify({version:1,analysis:{status:'estimated',segments:[]},manual_segments:null})});child.stdin.write=value=>{input=value;};return child;}});
  assert.equal(typeof services.analyzeStructure,'function');
  const audioPath=path.join(root,'song.wav');fs.writeFileSync(audioPath,'audio');
  const result=await services.analyzeStructure({audioPath,grid:{duration:8,bars:[{start:0,section:'manual text'},{start:4}]}});
  assert.equal(result.version,1);assert.ok(args.includes('analyze-structure'));assert.ok(!args.includes('analyze'));
  assert.equal(args[args.indexOf('--grid')+1],'-');
  assert.deepEqual(JSON.parse(input),{duration:8,bars:[{start:0},{start:4}]});
  await assert.rejects(services.analyzeStructure({audioPath,grid:{duration:8,bars:[{start:NaN}]}}),/grid|finite/i);
});

test("desktop relink retains registered stems and replaces stale destination associations", async t => {
  const calls = [];
  const { root, services } = makeServices(t, {
    pythonCandidates: [{ command: "python" }],
    spawnImpl(_command, args) {
      calls.push(args);
      return fakeChild({ stdout: JSON.stringify({ ok: true, events: [] }) });
    }
  });
  const [missing, restored, vocals, lead, drums, session] =
    ["missing.wav", "restored.wav", "combined.wav", "lead.wav", "drums.wav", "song.json"].map(n => path.join(root, n));
  for (const file of [restored, vocals, lead, drums]) fs.writeFileSync(file, path.basename(file));
  async function open(audioPath, voice) {
    fs.writeFileSync(session, JSON.stringify({ audio: {path: audioPath}, chart: {stems: {
      ok: true, stems: [{name: "vocals", path: voice}, {name: "drums", path: drums}],
      extra_stems: [{name: "vocals_lead", path: lead}]
    }}}));
    await services.readSessionFile(session);
  }
  await open(restored, drums);
  await open(missing, vocals);
  services.relinkStudySources(missing, restored);
  assert.deepEqual(services.resolveStudySourcePaths(restored, ["full_mix"]), {full_mix: restored});
  assert.deepEqual(services.resolveStudySourcePaths(restored, ["vocals", "drums"]), {vocals, drums});
  await services.analyzeMelody({audioPath: restored, melodySource: "vocals_lead"});
  assert.ok(calls.at(-1).includes(lead));
  await open(restored, drums);
  assert.equal(services.resolveStudySourcePaths(restored, ["vocals"]).vocals, drums);
  assert.equal(services.resolveStudySourcePaths(missing, ["vocals"]).vocals, vocals);
  services.relinkStudySources(null, restored);
  assert.throws(() => services.resolveStudySourcePaths(restored, ["vocals"]), /unavailable/);
});

test("range analysis sends exact inputs to backend and resolves only registered desktop stems", async (t) => {
  let args;
  const { root, services } = makeServices(t, {
    pythonCandidates: [{ command: "python", prefix: [] }],
    spawnImpl(_command, value) { args = value; return fakeChild({ stdout: JSON.stringify({ chord: "C/E" }) }); }
  });
  const song = path.join(root, "song.wav"); const bass = path.join(root, "bass.wav");
  fs.writeFileSync(song, "audio"); fs.writeFileSync(bass, "bass");
  const session = path.join(root, "session.json");
  fs.writeFileSync(session, JSON.stringify({ audio: { path: song }, chart: { stems: { ok: true, stems: [{ name: "bass", path: bass }] } } }));
  await services.readSessionFile(session);
  assert.deepEqual(services.resolveStudySourcePaths(song, ["bass"]), { bass });
  assert.throws(() => services.resolveStudySourcePaths(song, ["other"]), /unavailable/);
  const result = await services.analyzeRange({ audioPath: song, sourcePaths: { bass }, start: .2, end: .8, options: { song_key: "C" } });
  assert.equal(result.chord, "C/E");
  assert.ok(args.includes("analyze-range"));
  assert.equal(args[args.indexOf("--end") + 1], "0.8");
  assert.deepEqual(JSON.parse(args[args.indexOf("--sources") + 1]), { bass });
});

function fakeChild({ stdout = "", stdoutChunks = [], stderr = "", code = 0, onSpawn } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = { write() {}, end() {} };
  queueMicrotask(() => {
    onSpawn?.();
    if (stdout) child.stdout.emit("data", Buffer.from(stdout));
    for (const chunk of stdoutChunks) child.stdout.emit("data", chunk);
    if (stderr) child.stderr.emit("data", Buffer.from(stderr));
    child.emit("close", code);
  });
  return child;
}

test('optional drums resolve prepared stems and never invoke main analysis', async t => {
  const calls=[];
  const {root,services}=makeServices(t,{pythonCandidates:[{command:'python'}],spawnImpl(command,args){
    calls.push(args);
    return fakeChild({stdout:JSON.stringify(args.includes('prepare-stems')
      ? {ok:true,stems:[{name:'drums',path:path.join(root,'drums.wav')}]}
      : {ok:true,events:[{time:.25,instrument:'kick',score:.8}]})});
  }});
  const audioPath=path.join(root,'song.wav');
  fs.writeFileSync(audioPath,'audio');fs.writeFileSync(path.join(root,'drums.wav'),'drums');
  await assert.rejects(services.analyzeDrums({audioPath}),/unavailable/);
  const stems=await services.prepareStems({audioPath});
  assert.equal(stems.stems[0].name,'drums');
  const result=await services.analyzeDrums({audioPath,force:true});
  assert.equal(result.events[0].instrument,'kick');
  assert.equal(calls.length,2);
  assert.ok(calls[0].includes('prepare-stems'));
  assert.ok(calls[1].includes('analyze-drums'));
  assert.ok(calls[1].includes('--force'));
  assert.ok(!calls.flat().includes('analyze'));
});

function makeServices(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-services-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const options = {
    appRoot: path.resolve(__dirname, "../.."),
    backendScript: path.resolve(__dirname, "../../backend/chordpilot.py"),
    tempDir: path.join(root, "temp"),
    coverDir: path.join(root, "covers"),
    importDir: path.join(root, "imports"),
    previewDir: path.join(root, "previews"),
    pythonCandidates: [],
    ffmpegPath: "ffmpeg",
    ytDlpPath: "yt-dlp",
    env: {},
    toUrl: (value) => `test://${path.basename(value)}`,
    emitLog: () => {},
    ...overrides
  };
  return { root, options, services: createChordPilotServices(options) };
}

test('optional melody resolves only the registered vocals stem and preserves session data',async t=>{
  let args;
  const {root,services}=makeServices(t,{pythonCandidates:[{command:'python'}],spawnImpl(_command,value){args=value;return fakeChild({stdout:JSON.stringify({ok:true,events:[]})});}});
  const audioPath=path.join(root,'song.wav'),vocals=path.join(root,'vocals.wav');fs.writeFileSync(audioPath,'audio');fs.writeFileSync(vocals,'voice');
  await assert.rejects(services.analyzeMelody({audioPath}),/unavailable/);
  const melody={ok:true,events:[{start:0,end:1,midi:72}],fingerprint:'test'};
  const session=path.join(root,'melody-session.json');fs.writeFileSync(session,JSON.stringify({audio:{path:audioPath},chart:{melody,stems:{ok:true,stems:[{name:'vocals',path:vocals}]}}}));
  const loaded=await services.readSessionFile(session);assert.deepEqual(loaded.session.chart.melody,melody);
  await services.analyzeMelody({audioPath,force:true});
  assert.ok(args.includes('analyze-melody'));assert.ok(args.includes(vocals));assert.ok(args.includes('--force'));assert.ok(!args.includes('analyze'));
});

test("preview filters clamp tempo and preserve pitch", () => {
  assert.match(buildAudioPreviewFilter(2, 1.25), /asetrate=/);
  assert.match(buildAudioPreviewFilter(0, 9), /atempo=2/);
});

test("YouTube URLs reject non-YouTube hosts", () => {
  assert.throws(() => normalizeYoutubeUrl("https://example.com/watch?v=x"), /Only YouTube/);
});

test("YouTube setup cancellation returns without starting a download", async (t) => {
  const { services } = makeServices(t, {
    ensureYoutubeTools: async () => null,
    spawnImpl() { throw new Error("cancelled setup must not launch yt-dlp"); }
  });
  assert.equal(await services.downloadYoutubeAudio("https://youtu.be/abc"), null);
});

test("YouTube download immediately uses newly installed tools for the original link", async (t) => {
  const calls = [];
  const { root, services } = makeServices(t, {
    ensureYoutubeTools: async () => ({ ytDlpPath: "installed-yt-dlp", ffmpegPath: "installed-ffmpeg", ytDlpFfmpegLocation: "/installed/tools", jsRuntime: "node:/installed/node" }),
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return fakeChild({ stdout: command === "installed-yt-dlp" ? path.join(root, "song.mp3") : "" });
    }
  });
  fs.writeFileSync(path.join(root, "song.mp3"), "audio");
  const audio = await services.downloadYoutubeAudio("https://youtu.be/abc");
  assert.equal(audio.sourceUrl, "https://www.youtube.com/watch?v=abc");
  assert.equal(calls[0].command, "installed-yt-dlp");
  assert.ok(calls[0].args.includes("node:/installed/node"));
  assert.ok(calls[0].args.includes("/installed/tools"));
  assert.equal(calls[0].args.at(-1), "https://www.youtube.com/watch?v=abc");
  assert.ok(calls.some((call) => call.command === "installed-ffmpeg"));
});

test("YouTube import preserves Chinese filenames with Windows output encoding", async (t) => {
  const { root, services } = makeServices(t, {
    spawnImpl(command, args) {
      if (command !== "yt-dlp") return fakeChild();
      const filename = path.join(root, "袁娅维 Tia Ray - Love Can Fly [LJZJhK6JL4s].mp3");
      const encodingIndex = args.indexOf("--encoding");
      // Windows' legacy output encoding drops the Chinese characters unless overridden.
      const stdout = encodingIndex >= 0 && args[encodingIndex + 1] === "utf-8" ? filename : filename.replace("袁娅维", "");
      return fakeChild({ stdout });
    }
  });
  const filename = path.join(root, "袁娅维 Tia Ray - Love Can Fly [LJZJhK6JL4s].mp3");
  fs.writeFileSync(filename, "audio");
  const audio = await services.downloadYoutubeAudio("https://youtu.be/LJZJhK6JL4s");
  assert.equal(audio.path, filename);
});

test("YouTube import preserves multibyte filenames split across stdout chunks", async (t) => {
  const { root, services } = makeServices(t, {
    spawnImpl(command) {
      if (command !== "yt-dlp") return fakeChild();
      const filename = path.join(root, "袁娅维 🎵 [abc].mp3");
      const bytes = Buffer.from(filename + "\n");
      const split = bytes.indexOf(Buffer.from("袁")) + 1;
      return fakeChild({ stdoutChunks: [bytes.subarray(0, split), bytes.subarray(split)] });
    }
  });
  const filename = path.join(root, "袁娅维 🎵 [abc].mp3");
  fs.writeFileSync(filename, "audio");
  const audio = await services.downloadYoutubeAudio("https://youtu.be/abc");
  assert.equal(audio.path, filename);
});

test("analysis uses installed FFmpeg even when a Python candidate has stale settings", async (t) => {
  let backendEnv;
  const { root, services } = makeServices(t, {
    pythonCandidates: [{ command: "python", prefix: ["backend.py"], env: { PYTHONHOME: "configured-home", CHORDPILOT_FFMPEG: "" } }],
    ensureYoutubeTools: async () => ({ ytDlpPath: "installed-yt-dlp", ffmpegPath: "installed-ffmpeg", jsRuntime: "deno:deno" }),
    spawnImpl(command, _args, options) {
      if (command === "python") { backendEnv = options.env; return fakeChild({ stdout: "{}" }); }
      return fakeChild({ stdout: command === "installed-yt-dlp" ? path.join(root, "song.mp3") : "" });
    }
  });
  fs.writeFileSync(path.join(root, "song.mp3"), "audio");
  await services.downloadYoutubeAudio("https://youtu.be/abc");
  await services.analyze({ audioPath: path.join(root, "song.mp3") });
  assert.equal(backendEnv.CHORDPILOT_FFMPEG, "installed-ffmpeg");
  assert.equal(backendEnv.PYTHONHOME, "configured-home");
});

test("session file operations round-trip JSON without Electron", async (t) => {
  const { root, services } = makeServices(t);
  const filename = path.join(root, "session.json");
  await services.writeSessionFile(filename, { app: "ChordPilot", version: 1 });
  assert.equal((await services.readSessionFile(filename)).session.version, 1);
});

test("consecutive desktop session saves keep the most recent edit", async t => {
  const { root, services } = makeServices(t);
  const file = path.join(root, "session.json");
  const first = services.writeSessionFile(file, {app:"ChordPilot",version:1,title: "old", notes: "x".repeat(4 * 1024 * 1024) });
  const last = services.writeSessionFile(file, {app:"ChordPilot",version:1,title: "new" });
  await Promise.all([first, last]);
  assert.equal(JSON.parse(fs.readFileSync(file)).title, "new");
});

test("failed session replacement preserves the previous JSON and removes its temporary file", async (t) => {
  const { root, services } = makeServices(t);
  const filename = path.join(root, "session.json");
  fs.writeFileSync(filename, '{"version":1}');
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (source, destination) => {
    if (destination === filename) throw new Error("replacement failed");
    return rename(source, destination);
  });
  await assert.rejects(services.writeSessionFile(filename, { app:"ChordPilot",version:1,chart:{title:"new"} }), /replacement failed/);
  assert.deepEqual(JSON.parse(fs.readFileSync(filename)), { version: 1 });
  assert.equal(fs.readdirSync(root).some((name) => name.endsWith(".part")), false);
});

test("factory creates configured runtime directories", (t) => {
  const { options } = makeServices(t);
  for (const directory of [options.tempDir, options.coverDir, options.importDir, options.previewDir]) {
    assert.equal(fs.statSync(directory).isDirectory(), true);
  }
});

test("audio export converts to the selected path without choosing a destination", async (t) => {
  const calls = [];
  const { root, services } = makeServices(t, {
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return fakeChild({ onSpawn: () => fs.writeFileSync(args.at(-1), "complete audio") });
    }
  });
  const sourcePath = path.join(root, "source.wav");
  const outputPath = path.join(root, "track.mp3");
  fs.writeFileSync(sourcePath, "RIFF");

  assert.deepEqual(await services.exportAudioTrack({ sourcePath, outputPath, format: "mp3" }), {
    path: outputPath,
    format: "mp3"
  });
  assert.equal(calls[0].command, "ffmpeg");
  assert.deepEqual(calls[0].args, [
    "-y", "-hide_banner", "-loglevel", "error", "-xerror", "-abort_on", "empty_output_stream",
    "-i", sourcePath, "-vn",
    "-codec:a", "libmp3lame", "-b:a", "192k", calls[0].args.at(-1)
  ]);
  assert.equal(path.extname(calls[0].args.at(-1)), ".mp3");
  assert.notEqual(calls[0].args.at(-1), outputPath);
  assert.equal(fs.readFileSync(outputPath, "utf8"), "complete audio");
});

test("analysis invokes configured Python candidates and enriches stem URLs", async (t) => {
  const calls = [];
  const payload = { stems: { stems: [] } };
  const { root, services } = makeServices(t, {
    pythonCandidates: [{ command: "python3", prefix: ["backend.py"], env: { TEST_ENV: "1" } }],
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });
      return fakeChild({ stdout: JSON.stringify(payload) });
    }
  });

  const vocals = path.join(root, "vocals.wav");
  fs.writeFileSync(vocals, "vocals");
  payload.stems.stems.push({ name: "vocals", path: vocals });
  const song = path.join(root, "song.wav");
  fs.writeFileSync(song, "audio");
  const result = await services.analyze({ audioPath: song, mode: "hq", options: { stems: true } });
  assert.equal(result.stems.stems[0].url, "test://vocals.wav");
  assert.deepEqual(calls[0].args, [
    "backend.py", "analyze", song, "--mode", "hq", "--options", JSON.stringify({ stems: true })
  ]);
  assert.equal(calls[0].options.shell, undefined);
});

test("chart export removes its temporary input after backend failure", async (t) => {
  let inputPath;
  const { root, services } = makeServices(t, {
    pythonCandidates: [{ command: "python3", prefix: ["backend.py"] }],
    spawnImpl(_command, args) {
      inputPath = args[2];
      assert.equal(fs.existsSync(inputPath), true);
      return fakeChild({ stderr: "export failed", code: 1 });
    }
  });

  await assert.rejects(
    services.exportChart({ chart: { title: "Song" }, format: "txt", outputPath: path.join(root, "song.txt") }),
    /export failed/
  );
  assert.equal(fs.existsSync(inputPath), false);
});

function previewWav() {
  const wav = Buffer.alloc(48);
  wav.write("RIFF");
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(2, 22);
  wav.writeUInt32LE(48000, 24);
  wav.writeUInt32LE(48000 * 4, 28);
  wav.writeUInt16LE(4, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(4, 40);
  return wav;
}

test("cleanup removes only previews generated by the service", async (t) => {
  let generatedPath;
  const { root, services } = makeServices(t, {
    spawnImpl(_command, args) {
      generatedPath = args.at(-1);
      return fakeChild({ onSpawn: () => fs.writeFileSync(generatedPath, previewWav()) });
    }
  });
  const sourcePath = path.join(root, "source.wav");
  fs.writeFileSync(sourcePath, "RIFF");

  await services.processAudioPreview({ audioPath: sourcePath, semitones: 2, tempoRate: 1.25 });
  assert.equal(fs.existsSync(generatedPath), true);
  services.cleanup();
  assert.equal(fs.existsSync(generatedPath), false);
  assert.equal(fs.existsSync(sourcePath), true);
});

test('reviewed melody export uses the untouched saved session and the explicit reviewed contour', async (t) => {
  const calls = [];
  const { root, services } = makeServices(t, {
    pythonCandidates: [{command:'python'}],
    spawnImpl(_command,args) { calls.push(args); return fakeChild({stdout:JSON.stringify({ok:true})}); }
  });
  const sessionPath=path.join(root,'Original session.json');
  const contourPath=path.join(root,'Reviewed contour.json');
  const outputPath=path.join(root,'Melody.mid');
  const bytes=' { "chart": {} }\n';
  fs.writeFileSync(sessionPath,bytes);fs.writeFileSync(contourPath,'{}\n');
  await assert.rejects(async()=>services.exportReviewedMelodyMidi({sessionPath,contourPath,outputPath,track:'bass'}),/melody|tracks/i);
  assert.equal(calls.length,0);
  await services.exportReviewedMelodyMidi({sessionPath,contourPath,outputPath,track:'melody'});
  await services.exportReviewedMelodyMidi({sessionPath,contourPath,outputPath,track:'all'});
  assert.deepEqual(calls.map(args=>args.slice(args.indexOf('export'))),['melody','all'].map(track=>['export',sessionPath,'midi',outputPath,'--reviewed-melody-contour',contourPath,'--midi-track',track]));
  assert.equal(fs.readFileSync(sessionPath,'utf8'),bytes);
});

test('reviewed contour binding errors are shown without retrying Python', async (t) => {
  let calls=0;
  const {root,services}=makeServices(t,{
    pythonCandidates:[{command:'python'},{command:'should-not-retry'}],
    spawnImpl(){
      calls++;
      return fakeChild({code:1,stdout:JSON.stringify({ok:false,error:"The contour does not match this saved session."})});
    }
  });
  const local=name=>path.join(root,name);
  await assert.rejects(services.exportReviewedMelodyMidi({sessionPath:local('saved.json'),contourPath:local('reviewed.json'),outputPath:local('out.mid'),track:'melody'}),/does not match this saved session/);
  assert.equal(calls,1);
});

test('edited contour export stages only the supplied projection and removes it after failure',async(t)=>{
  let staged;
  const {root,services}=makeServices(t,{
    pythonCandidates:[{command:'python'}],
    spawnImpl(_command,args){
      assert.equal(args.at(-2),'--edited-midi-projection');
      staged=args.at(-1);
      assert.deepEqual(JSON.parse(fs.readFileSync(staged,'utf8')),{midi_track:'all',bars:[]});
      return fakeChild({code:1,stdout:JSON.stringify({ok:false,error:'The edited chart clock differs'})});
    }
  });
  const local=name=>path.join(root,name);
  await assert.rejects(services.exportReviewedMelodyMidi({
    sessionPath:local('saved.json'),contourPath:local('reviewed.json'),outputPath:local('out.mid'),
    track:'all',editedProjection:{midi_track:'all',bars:[]}
  }),/clock differs/);
  assert.ok(staged);
  assert.equal(fs.existsSync(staged),false);
});


test('optional isolated melody uses an explicitly requested registered lead and falls back to combined vocals',async t=>{
  const calls=[];
  const {root,services}=makeServices(t,{pythonCandidates:[{command:'python'}],spawnImpl(_command,args){calls.push(args);return fakeChild({stdout:JSON.stringify({ok:true,events:[],source:'vocals'})});}});
  const audioPath=path.join(root,'song.wav'),vocals=path.join(root,'voice.wav'),lead=path.join(root,'lead.wav');
  for(const p of [audioPath,vocals])fs.writeFileSync(p,Buffer.alloc(300000));
  const distinct = Buffer.alloc(300000);
  distinct[distinct.length-1]=1;
  fs.writeFileSync(lead,distinct);
  const session=path.join(root,'session.json');
  fs.writeFileSync(session,JSON.stringify({audio:{path:audioPath},chart:{stems:{ok:true,stems:[{name:'vocals',path:vocals}],extra_stems:[{name:'vocals_lead',path:lead}]}}}));
  await services.readSessionFile(session);
  assert.equal((await services.analyzeMelody({audioPath})).source,'vocals');assert.ok(calls.at(-1).includes(vocals));
  assert.equal((await services.analyzeMelody({audioPath,melodySource:'vocals_lead'})).source,'vocals_lead');assert.ok(calls.at(-1).includes(lead));
  fs.copyFileSync(vocals,lead);
  const copied=await services.analyzeMelody({audioPath,melodySource:'vocals_lead'});
  assert.equal(copied.source,'vocals');
  assert.equal(copied.source_fallback,'vocals_lead');
  assert.ok(calls.at(-1).includes(vocals));
  fs.unlinkSync(lead);fs.linkSync(vocals,lead);
  const alias=await services.analyzeMelody({audioPath,melodySource:'vocals_lead'});
  assert.equal(alias.source,'vocals');
  assert.equal(alias.source_fallback,'vocals_lead');
  assert.ok(calls.at(-1).includes(vocals));
  fs.unlinkSync(lead);fs.mkdirSync(lead);
  const fallback=await services.analyzeMelody({audioPath,melodySource:'vocals_lead'});
  assert.equal(fallback.source,'vocals');assert.equal(fallback.source_fallback,'vocals_lead');assert.ok(calls.at(-1).includes(vocals));
  assert.throws(()=>services.resolveStudySourcePaths(audioPath,['vocals_lead']),/available audio source/);
});

test('vocal pair source mismatch is shown instead of retrying Python', async (t) => {
  const calls=[];
  const {root,services}=makeServices(t,{
    pythonCandidates:[{command:'python'},{command:'should-not-retry'}],
    spawnImpl(command,args){
      calls.push([command,...args.slice(-4)]);
      return fakeChild({code:1,stdout:JSON.stringify({ok:false,error:'Does not match the registered combined vocals.'})});
    }
  });
  const sessionPath=path.join(root,'saved.json');
  const pairDirectory=path.join(root,'prepared');
  const newDirectory=path.join(root,'new');
  await assert.rejects(services.importVocalPair({sessionPath,pairDirectory,newDirectory}),/registered combined vocals/);
  assert.deepEqual(calls,[['python','import-vocal-pair',sessionPath,pairDirectory,newDirectory]]);
});

test('local vocal-pair generation passes only the selected saved file, weights, and new folder', async (t) => {
  const calls=[];
  const {root,services}=makeServices(t,{
    pythonCandidates:[{command:'python'},{command:'not-needed'}],
    spawnImpl(command,args){
      calls.push([command,...args.slice(-4)]);
      return fakeChild({code:1,stdout:JSON.stringify({ok:false,error:'Local weights did not match.'})});
    }
  });
  const sessionPath=path.join(root,'saved.json');
  const checkpointPath=path.join(root,'local.onnx');
  const newDirectory=path.join(root,'new');
  await assert.rejects(services.generateVocalPair({sessionPath,checkpointPath,newDirectory}),/Local weights did not match/);
  assert.deepEqual(calls,[['python','generate-vocal-pair',sessionPath,checkpointPath,newDirectory]]);
});

test("vocal cancellation is a normal backend result, scoped by an explicit local token", async (t) => {
  const calls = [];
  const { root, services } = makeServices(t, {
    pythonCandidates: [{ command: "python" }, { command: "not-needed" }],
    spawnImpl(command, args) {
      calls.push([command, ...args.slice(-6)]);
      return fakeChild({ code: 0, stdout: JSON.stringify({ ok: true, cancelled: true }) });
    },
  });
  const sessionPath = path.join(root, "old.json");
  const checkpointPath = path.join(root, "model.onnx");
  const newDirectory = path.join(root, "new");
  const cancelFile = path.join(root, "job", "cancel");
  assert.deepEqual(await services.generateVocalPair({ sessionPath, checkpointPath, newDirectory, cancelFile }),
    { ok: true, cancelled: true });
  assert.deepEqual(calls, [["python", "generate-vocal-pair", sessionPath, checkpointPath, newDirectory, "--cancel-file", cancelFile]]);
});

test("drum velocity template binds the chosen saved source and reports actionable failures", async (t) => {
  const calls = [];
  const { root, services } = makeServices(t, {
    pythonCandidates: [{ command: "python" }, { command: "should-not-retry" }],
    spawnImpl(command,args) {
      calls.push([command, ...args.slice(-3)]);
      return fakeChild({ code: 1, stdout: JSON.stringify({ ok: false, error: "Needs current drum analysis." }) });
    },
  });
  const sessionPath=path.join(root,"saved.json");
  const outputPath=path.join(root,"template.json");
  await assert.rejects(async () => services.prepareDrumVelocityReview({ sessionPath, outputPath }), /Needs current drum analysis/);
  assert.deepEqual(calls,[["python","prepare-drum-velocity-review",sessionPath,outputPath]]);
});

test("session reopen excludes exactly rewrapped combined vocal audio from lead/backing lanes", async t => {
  const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(_command,args){
    return fakeChild({stdout:JSON.stringify({ok:true,events:[],path:args[1]})});
  }});
  const combined=path.join(root,"vocals.wav"), lead=path.join(root,"lead.wav"), backing=path.join(root,"backing.wav");
  // Real RIFF PCM payload with optional independent metadata; no perceptual threshold.
  const chunk=(id,data)=>{const h=Buffer.alloc(8);h.write(id);h.writeUInt32LE(data.length,4);return Buffer.concat([h,data,Buffer.alloc(data.length%2)]);};
  const wav=(samples,metadata)=>{const fmt=Buffer.alloc(16);fmt.writeUInt16LE(1,0);fmt.writeUInt16LE(1,2);fmt.writeUInt32LE(44100,4);fmt.writeUInt32LE(88200,8);fmt.writeUInt16LE(2,12);fmt.writeUInt16LE(16,14);
    const body=Buffer.concat([Buffer.from("WAVE"),chunk("fmt ",fmt),...(metadata?[chunk("JUNK",Buffer.from(metadata))]:[]),chunk("data",samples)]);
    const h=Buffer.alloc(8);h.write("RIFF");h.writeUInt32LE(body.length,4);return Buffer.concat([h,body]);};
  const pcm=Buffer.from([1,2,3,4,5,6,7,8]);fs.writeFileSync(combined,wav(pcm));
  fs.writeFileSync(lead,wav(pcm,"different wrapper"));fs.copyFileSync(combined,backing);
  const session=path.join(root,"session.json");fs.writeFileSync(session,JSON.stringify({audio:{path:combined},chart:{stems:{ok:true,stems:[{name:"vocals",path:combined}],extra_stems:[{name:"vocals_lead",path:lead},{name:"vocals_backing",path:backing}]}}}));
  const original=fs.readFileSync(session);
  const opened=(await services.readSessionFile(session)).session;
  assert.deepEqual(opened.chart.stems.extra_stems.map(s=>s.exists),[false,false]);
  assert.deepEqual(opened.chart.stems.extra_stems.map(s=>s.path),[lead,backing]);
  const fallback=await services.analyzeMelody({audioPath:combined,melodySource:"vocals_lead",sourcePaths:{vocals:combined,vocals_lead:lead}});
  assert.equal(fallback.source,"vocals");assert.equal(fallback.source_fallback,"vocals_lead");
  // Actual differing sample must stay available regardless of container metadata.
  const changed=Buffer.from(pcm);changed[0]=9;fs.writeFileSync(lead,wav(changed,"different wrapper"));
  fs.unlinkSync(backing);
  const reopened=(await services.readSessionFile(session)).session;
  assert.deepEqual(reopened.chart.stems.extra_stems.map(s=>s.exists),[true,false]);
  assert.equal((await services.analyzeMelody({audioPath:combined,melodySource:"vocals_lead"})).source,"vocals_lead");
  assert.deepEqual(original,fs.readFileSync(session));
});


test("lossless WAV re-encoding cannot masquerade as isolated vocal estimates", async t => {
  const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(_command,args){
    return fakeChild({stdout:JSON.stringify({ok:true,events:[],path:args[1]})});
  }});
  const combined=path.join(root,"vocals.wav"), lead=path.join(root,"lead.wav"), backing=path.join(root,"backing.wav");
  const samples=Array.from({length:49167},(_,i)=>(i*373%65536)-32768);
  const wav=(bits,values,format=1,ext=false)=>{
    const width=bits/8,fmt=Buffer.alloc(ext?40:16),pcm=Buffer.alloc(values.length*width);
    fmt.writeUInt16LE(ext?0xfffe:format,0);fmt.writeUInt16LE(1,2);fmt.writeUInt32LE(44100,4);fmt.writeUInt32LE(44100*width,8);fmt.writeUInt16LE(width,12);fmt.writeUInt16LE(bits,14);
    if(ext){fmt.writeUInt16LE(22,16);fmt.writeUInt16LE(bits,18);fmt.writeUInt32LE(4,20);Buffer.from(format===1?"0100000000001000800000aa00389b71":"0300000000001000800000aa00389b71","hex").copy(fmt,24);}
    values.forEach((v,i)=>{if(format===3){if(width===4)pcm.writeFloatLE(v/32768,i*width);else pcm.writeDoubleLE(v/32768,i*width);}else pcm.writeIntLE(v*2**(bits-16),i*width,width);});
    const chunk=(id,data)=>{const h=Buffer.alloc(8);h.write(id);h.writeUInt32LE(data.length,4);return Buffer.concat([h,data,Buffer.alloc(data.length%2)]);};
    const body=Buffer.concat([Buffer.from("WAVE"),chunk("fmt ",fmt),chunk("data",pcm)]),h=Buffer.alloc(8);h.write("RIFF");h.writeUInt32LE(body.length,4);return Buffer.concat([h,body]);
  };
  fs.writeFileSync(combined,wav(16,samples));fs.writeFileSync(lead,wav(24,samples,1,true));fs.writeFileSync(backing,wav(32,samples,3));
  const session=path.join(root,"session.json");fs.writeFileSync(session,JSON.stringify({audio:{path:combined},chart:{stems:{ok:true,stems:[{name:"vocals",path:combined}],extra_stems:[{name:"vocals_lead",path:lead},{name:"vocals_backing",path:backing}]}}}));
  const original=fs.readFileSync(session);
  assert.deepEqual((await services.readSessionFile(session)).session.chart.stems.extra_stems.map(s=>s.exists),[false,false]);
  assert.equal((await services.analyzeMelody({audioPath:combined,melodySource:"vocals_lead"})).source,"vocals");
  // Some WAV writers omit the alignment byte after an odd final data chunk.
  const unpadded = wav(24, samples).subarray(0, -1);
  unpadded.writeUInt32LE(unpadded.length - 8, 4);
  fs.writeFileSync(lead, unpadded);
  assert.equal((await services.readSessionFile(session)).session.chart.stems.extra_stems[0].exists, false);
  const changed=[...samples];changed[changed.length-1]+=1;
  fs.writeFileSync(lead,wav(24,changed,1,true));
  assert.deepEqual((await services.readSessionFile(session)).session.chart.stems.extra_stems.map(s=>s.exists),[true,false]);
  assert.equal((await services.analyzeMelody({audioPath:combined,melodySource:"vocals_lead"})).source,"vocals_lead");
  // IEEE signed zero is numerically identical audio even with the same WAV encoding.
  const signedZeros=samples.map(v=>v===0?-0:v);
  fs.writeFileSync(combined,wav(32,samples,3));fs.writeFileSync(lead,wav(32,signedZeros,3));
  assert.deepEqual((await services.readSessionFile(session)).session.chart.stems.extra_stems.map(s=>s.exists),[false,false]);
  assert.equal((await services.analyzeMelody({audioPath:combined,melodySource:"vocals_lead"})).source,"vocals");
  const different=[...signedZeros];different[samples.indexOf(0)]=.0001;
  fs.writeFileSync(lead,wav(32,different,3));
  assert.deepEqual((await services.readSessionFile(session)).session.chart.stems.extra_stems.map(s=>s.exists),[true,false]);
  fs.writeFileSync(combined,wav(64,samples,3,true));fs.writeFileSync(lead,wav(64,signedZeros,3,true));
  assert.deepEqual((await services.readSessionFile(session)).session.chart.stems.extra_stems.map(s=>s.exists),[false,false]);
  fs.writeFileSync(lead,wav(64,different,3,true));
  assert.deepEqual((await services.readSessionFile(session)).session.chart.stems.extra_stems.map(s=>s.exists),[true,false]);
  fs.writeFileSync(combined,wav(32,samples,3));fs.writeFileSync(lead,wav(64,samples,3,true));
  assert.deepEqual((await services.readSessionFile(session)).session.chart.stems.extra_stems.map(s=>s.exists),[false,false]);
  assert.deepEqual(fs.readFileSync(session),original);
});

test("vocal aliases and melody fallback use the same first playable mix as the mixer", async t => {
  const {root, services} = makeServices(t);
  const combined = path.join(root, "combined.wav");
  const duplicate = path.join(root, "second.wav");
  const lead = path.join(root, "lead.wav");
  fs.writeFileSync(combined, "vocals");
  fs.writeFileSync(duplicate, "different");
  fs.copyFileSync(combined, lead);
  const session = path.join(root, "review.json");
  const stems = [
    {name:"vocals", path:path.join(root, "missing.wav")},
    {name:"vocals", path:combined},
    {name:"vocals", path:duplicate}
  ];
  fs.writeFileSync(session, JSON.stringify({audio:{path:combined}, chart:{stems:{
    ok:true, stems, extra_stems:[{name:"vocals_lead", path:lead}]
  }}}));
  const opened = (await services.readSessionFile(session)).session.chart.stems;
  assert.equal(opened.extra_stems[0].exists, false);
  assert.equal(opened.stems[0].url, "");
  assert.equal(services.resolveStudySourcePaths(combined, ["vocals"]).vocals, combined);
});

test("reopened bass study follows first playable take, including missing and restored files", async t => {
  const {root, services} = makeServices(t);
  const file = name => path.join(root,name + ".wav");
  const song=file("mix"), a=file("a"), b=file("b"), absent=file("later");
  for (const p of [song,a,b]) fs.writeFileSync(p,p);
  const session=path.join(root,"reorder.json");
  for (const [rows,expected] of [[[a,b],a],[[b,a],b],[[absent,b],b]]) {
    fs.writeFileSync(session,JSON.stringify({audio:{path:song},chart:{stems:{ok:true,stems:rows.map(p=>({name:"bass",path:p}))}}}));
    const loaded=(await services.readSessionFile(session)).session.chart.stems.stems;
    assert.equal(services.resolveStudySourcePaths(song,["bass"]).bass,expected);
    assert.equal(loaded.find(s=>s.url && s.exists!==false).path,expected);
  }
  fs.writeFileSync(absent,"restored");
  await services.readSessionFile(session);
  assert.equal(services.resolveStudySourcePaths(song,["bass"]).bass,absent);
});

test("malformed nonvocal paths cannot prevent a valid session from reopening",async t=>{
  const {root,services}=makeServices(t),mix=path.join(root,"mix.wav"),session=path.join(root,"song.json");
  fs.writeFileSync(mix,"sound");
  for (const bad of ["bad\0name.wav",path.join(mix,"child.wav"),{unexpected:"path"}]) {
    fs.writeFileSync(session,JSON.stringify({audio:{path:mix},chart:{stems:{ok:true,stems:[{name:"bass",path:bad},{name:"bass",path:mix}]}}}));
    const loaded=(await services.readSessionFile(session)).session.chart.stems.stems;
    assert.deepEqual(loaded.map(x=>x.exists),[false,true]);assert.equal(loaded[0].url,"");
    assert.equal(services.resolveStudySourcePaths(mix,["bass"]).bass,mix);
  }
});

test('missing optional model errors are typed without retry or exposing backend stderr',async t=>{
 for(const [method,payload,expected] of [
  ['analyze','Beat This! is optional. Install its packages/checkpoint as described in docs/beat-tracking.md, or select Onset tracking.','BEAT_THIS_UNAVAILABLE'],
  ['prepareStems','Demucs is not installed. Install it with `python -m pip install demucs` or set CHORDPILOT_DEMUCS.','DEMUCS_UNAVAILABLE'],
  ['analyze','Stem separation failed: Demucs is not installed. Install it with `python -m pip install demucs` or set CHORDPILOT_DEMUCS.','DEMUCS_UNAVAILABLE']
 ]){
  let calls=0;const {root,services}=makeServices(t,{pythonCandidates:[{command:'one'},{command:'two'}],spawnImpl(){calls++;return fakeChild({stdout:JSON.stringify({ok:false,error:payload}),stderr:'private /home/user/audio.wav',code:1})}});
  const audioPath=path.join(root,'song.wav');fs.writeFileSync(audioPath,'fixture');
  await assert.rejects(services[method]({audioPath}),err=>err.code===expected&&!err.message.includes('/home/user'));
  assert.equal(calls,1);
 }
});

test("desktop relink never transcribes a separately moved stem replaced by an empty file or directory", async t => {
  let backendCalls = 0;
  const {root, services} = makeServices(t, {
    pythonCandidates: [{command:"python"}],
    spawnImpl() { backendCalls++; return fakeChild({stdout:JSON.stringify({ok:true,events:[]})}); }
  });
  const [missing, restored, vocals, lead, drums, session] =
    ["missing.wav","restored.wav","vocals.wav","lead.wav","drums.wav","song.json"].map(n=>path.join(root,n));
  for (const p of [restored,vocals,lead,drums]) fs.writeFileSync(p,path.basename(p));
  fs.writeFileSync(session,JSON.stringify({audio:{path:missing},chart:{stems:{ok:true,
    stems:[{name:"vocals",path:vocals},{name:"drums",path:drums}],
    extra_stems:[{name:"vocals_lead",path:lead}]}}}));
  await services.readSessionFile(session);
  services.relinkStudySources(missing,restored);
  assert.equal(services.resolveStudySourcePaths(restored,["vocals"]).vocals,vocals);
  await services.analyzeMelody({audioPath:restored,melodySource:"vocals_lead"});
  assert.equal(backendCalls,1);
  fs.renameSync(vocals,vocals+".moved");
  fs.renameSync(lead,lead+".moved");
  fs.renameSync(drums,drums+".moved");
  fs.writeFileSync(vocals,"");
  fs.mkdirSync(drums);
  assert.throws(()=>services.resolveStudySourcePaths(restored,["vocals"]),/unavailable/);
  await assert.rejects(services.analyzeMelody({audioPath:restored,melodySource:"vocals_lead"}),/unavailable/);
  await assert.rejects(services.analyzeDrums({audioPath:restored}),/unavailable/);
  assert.equal(backendCalls,1);
  assert.equal(services.resolveStudySourcePaths(restored,["full_mix"]).full_mix,restored);
  fs.rmSync(vocals); fs.rmdirSync(drums);
  for (const p of [vocals,lead,drums]) fs.renameSync(p+".moved",p);
  assert.deepEqual(services.resolveStudySourcePaths(restored,["vocals","drums"]),{vocals,drums});
});

test("session reopen treats zero-byte or directory placeholders as unlinked original and extra stem paths", async t => {
  const {root, services} = makeServices(t);
  const mix=path.join(root,"mix.wav"), piano=path.join(root,"piano.wav"), session=path.join(root,"song.json");
  fs.writeFileSync(session,JSON.stringify({audio:{path:mix},chart:{stems:{ok:true,stems:[],
    extra_stems:[{name:"piano",path:piano}]}}}));
  for (const make of [p=>fs.writeFileSync(p,""),p=>fs.mkdirSync(p)]) {
    make(mix); make(piano);
    const opened=(await services.readSessionFile(session)).session;
    assert.equal(opened.audio.exists,false);
    assert.equal(opened.chart.stems.extra_stems[0].exists,false);
    assert.equal(opened.chart.stems.extra_stems[0].url,"");
    fs.rmSync(mix,{recursive:true});fs.rmSync(piano,{recursive:true});
  }
  fs.writeFileSync(mix,"recording");fs.writeFileSync(piano,"stem");
  const opened=(await services.readSessionFile(session)).session;
  assert.equal(opened.audio.exists,true);
  assert.equal(opened.chart.stems.extra_stems[0].exists,true);
});

test("preview, export, structure, stem prep, and session audio URL also reject zero-byte or directory placeholders", async t => {
  let spawns = 0;
  const { root, services } = makeServices(t, {
    ffmpegPath: "ffmpeg",
    pythonCandidates: [{ command: "python" }],
    spawnImpl() { spawns++; return fakeChild({ stdout: "{}" }); }
  });
  const bad = path.join(root, "placeholder.wav"), cover = path.join(root, "cover.jpg"), session = path.join(root, "s.json");
  fs.writeFileSync(session, JSON.stringify({ audio: { path: bad, coverPath: cover }, chart: { bars: [] } }));
  for (const make of [p => fs.writeFileSync(p, ""), p => fs.mkdirSync(p)]) {
    make(bad); make(cover);
    const opened = (await services.readSessionFile(session)).session;
    assert.equal(opened.audio.exists, false);
    assert.equal(opened.audio.url, "");
    assert.equal(opened.audio.coverUrl, "");
    await assert.rejects(services.processAudioPreview({ audioPath: bad }), /Choose an audio file/);
    await assert.rejects(services.exportAudioTrack({ sourcePath: bad, outputPath: path.join(root, "out.wav") }), /missing for export/);
    await assert.rejects(services.analyzeStructure({ audioPath: bad, grid: { duration: 4, bars: [{ start: 0 }] } }), /Original audio is unavailable/);
    await assert.rejects(services.prepareStems({ audioPath: bad }), /Original audio is unavailable/);
    assert.equal(spawns, 0);
    fs.rmSync(bad, { recursive: true }); fs.rmSync(cover, { recursive: true });
  }
});

test("desktop choose/relink and full or range analysis never accept missing, empty or directory recordings", async t => {
  let spawns = 0;
  const { root, services } = makeServices(t, {
    pythonCandidates: [{ command: "python" }],
    spawnImpl() { spawns++; return fakeChild({ stdout: "{}" }); }
  });
  const song = path.join(root,"song.wav"), stem = path.join(root,"stem.wav");
  fs.writeFileSync(stem,"nonempty stem");
  for (const make of [() => {}, p=>fs.writeFileSync(p,""), p=>fs.mkdirSync(p)]) {
    make(song);
    await assert.rejects(services.buildAudioPayload(song), /audio.*unavailable/i);
    await assert.rejects(services.analyze({audioPath:song}), /audio.*unavailable/i);
    await assert.rejects(services.analyzeRange({audioPath:song,sourcePaths:{bass:stem},start:0,end:1}), /audio.*unavailable/i);
    assert.equal(spawns,0);
    fs.rmSync(song,{recursive:true,force:true});
  }
  fs.writeFileSync(song,"nonempty recording");
  fs.truncateSync(stem);
  await assert.rejects(services.analyzeRange({audioPath:song,sourcePaths:{bass:stem},start:0,end:1}), /bass.*unavailable/i);
  assert.equal(spawns,0);
  fs.writeFileSync(stem,"restored stem");
  await services.analyzeRange({audioPath:song,sourcePaths:{bass:stem},start:0,end:1});
  assert.equal(spawns,1);
});

test("desktop requests cannot analyze a different registered stem take than the displayed take", async t => {
  const calls=[];
  const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(_command,args){calls.push(args);return fakeChild({stdout:JSON.stringify({ok:true,events:[]})});}});
  const song=path.join(root,"song.wav"), session=path.join(root,"take.json");
  fs.writeFileSync(song,"song");
  const take=n=>Object.fromEntries(["bass","drums","vocals","vocals_lead"].map(name=>{
    const file=path.join(root,name+n+".wav");fs.writeFileSync(file,name+n);return [name,file];
  }));
  const a=take(1), b=take(2);
  async function open(paths) {
    fs.writeFileSync(session,JSON.stringify({audio:{path:song},chart:{stems:{ok:true,stems:["bass","drums","vocals"].map(name=>({name,path:paths[name]})),extra_stems:[{name:"vocals_lead",path:paths.vocals_lead}]}}}));
    await services.readSessionFile(session);
  }
  await open(a);
  assert.deepEqual(services.resolveStudySourcePaths(song,["bass"],{bass:a.bass}),{bass:a.bass});
  await open(b);
  assert.throws(()=>services.resolveStudySourcePaths(song,["bass"],{bass:a.bass}),/changed/);
  await assert.rejects(services.analyzeDrums({audioPath:song,expectedStemPaths:{drums:a.drums}}),/changed/);
  await assert.rejects(services.analyzeMelody({audioPath:song,expectedStemPaths:{vocals:a.vocals}}),/changed/);
  await assert.rejects(services.analyzeMelody({audioPath:song,melodySource:"vocals_lead",expectedStemPaths:{vocals:a.vocals,vocals_lead:a.vocals_lead}}),/changed/);
  assert.equal(calls.length,0);
  assert.deepEqual(services.resolveStudySourcePaths(song,["bass"],{bass:b.bass}),{bass:b.bass});
  await services.analyzeDrums({audioPath:song,expectedStemPaths:{drums:b.drums}});
  await services.analyzeMelody({audioPath:song,melodySource:"vocals_lead",expectedStemPaths:{vocals:b.vocals,vocals_lead:b.vocals_lead}});
  assert.ok(calls[0].includes(b.drums));assert.ok(calls[1].includes(b.vocals_lead));
  fs.unlinkSync(b.vocals_lead);
  const fallback=await services.analyzeMelody({audioPath:song,melodySource:"vocals_lead",expectedStemPaths:{vocals:b.vocals,vocals_lead:b.vocals_lead}});
  assert.equal(fallback.source,"vocals");assert.ok(calls[2].includes(b.vocals));
});

test("default file URLs encode #/%/? cleanly and audio export refuses overwriting its source file", async (t) => {
  const { fileURLToPath } = require("node:url");
  let spawns = 0;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-url-export-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const services = createChordPilotServices({
    appRoot: root,
    backendScript: path.join(root, "backend.py"),
    tempDir: path.join(root, "tmp"),
    coverDir: path.join(root, "covers"),
    importDir: path.join(root, "imports"),
    previewDir: path.join(root, "previews"),
    pythonCandidates: [],
    ffmpegPath: "ffmpeg",
    ytDlpPath: "yt-dlp",
    spawnImpl() { spawns += 1; return fakeChild(); }
  });
  const tricky = path.join(root, "F#m 100% Take.wav");
  fs.writeFileSync(tricky, "ORIGINAL_BYTES");
  const payload = await services.buildAudioPayload(tricky);
  assert.equal(payload.url.includes("#"), false);
  assert.equal(fileURLToPath(payload.url), tricky);
  spawns = 0;

  await assert.rejects(services.exportAudioTrack({ sourcePath: tricky, outputPath: tricky, format: "wav" }), /different destination/i);
  if (process.platform === "win32") {
    await assert.rejects(services.exportAudioTrack({ sourcePath: tricky, outputPath: tricky.toUpperCase(), format: "wav" }), /different destination/i);
  }
  assert.equal(spawns, 0);
  assert.equal(fs.readFileSync(tricky, "utf8"), "ORIGINAL_BYTES");
});

test("audio export rejects a hard-linked source before spawning the encoder", async t => {
  let spawns = 0;
  const { root, services } = makeServices(t, { spawnImpl() { spawns++; return fakeChild(); } });
  const sourcePath = path.join(root, "source.wav"), outputPath = path.join(root, "alias.wav");
  fs.writeFileSync(sourcePath, "original");
  fs.linkSync(sourcePath, outputPath);
  await assert.rejects(services.exportAudioTrack({ sourcePath, outputPath, format: "wav" }), /different destination/i);
  assert.equal(spawns, 0);
  assert.equal(fs.readFileSync(sourcePath, "utf8"), "original");
  assert.equal(fs.readFileSync(outputPath, "utf8"), "original");
});

test("failed encoder preserves an existing destination, the source, and removes incomplete staging", async t => {
  const { root, services } = makeServices(t, {
    spawnImpl(_command, args) { return fakeChild({code: 1, stderr: "encoder failed", onSpawn: () => fs.writeFileSync(args.at(-1), "partial")}); }
  });
  const sourcePath = path.join(root, "source.wav"), outputPath = path.join(root, "previous.mp3");
  fs.writeFileSync(sourcePath, "original");
  fs.writeFileSync(outputPath, "previous good export");
  const before = fs.readdirSync(root).sort();
  await assert.rejects(services.exportAudioTrack({ sourcePath, outputPath, format: "mp3" }), /encoder failed/);
  assert.equal(fs.readFileSync(sourcePath, "utf8"), "original");
  assert.equal(fs.readFileSync(outputPath, "utf8"), "previous good export");
  assert.deepEqual(fs.readdirSync(root).sort(), before);
});

test("a late source alias or missing encoder output never replaces the destination", async t => {
  let changeDestination = false;
  const { root, services } = makeServices(t, {
    spawnImpl(_command, args) {
      return fakeChild({ onSpawn() {
        if (!changeDestination) return;
        fs.writeFileSync(args.at(-1), "encoded");
        fs.linkSync(sourcePath, outputPath);
      } });
    }
  });
  const sourcePath = path.join(root, "source.wav");
  const outputPath = path.join(root, "result.wav");
  fs.writeFileSync(sourcePath, "original");
  await assert.rejects(services.exportAudioTrack({ sourcePath, outputPath }), /did not produce/);
  assert.equal(fs.existsSync(outputPath), false);
  changeDestination = true;
  await assert.rejects(services.exportAudioTrack({ sourcePath, outputPath }), /different destination/);
  assert.equal(fs.readFileSync(outputPath, "utf8"), "original");
  assert.equal(fs.readdirSync(root).some(name => name.startsWith(".chordpilot-export-")), false);
});

test("successful audio replacement commits only complete output and leaves no staging", async t => {
  const { root, services } = makeServices(t, {
    spawnImpl(_command, args) { return fakeChild({onSpawn: () => {
      assert.equal(fs.readFileSync(outputPath, "utf8"), "previous");
      assert.notEqual(args.at(-1), outputPath);
      fs.writeFileSync(args.at(-1), "complete new audio");
    }}); }
  });
  const sourcePath = path.join(root, "source.wav"), outputPath = path.join(root, "previous.flac");
  fs.writeFileSync(sourcePath, "original");
  fs.writeFileSync(outputPath, "previous");
  const before = fs.readdirSync(root).sort();
  assert.deepEqual(await services.exportAudioTrack({ sourcePath, outputPath, format: "flac" }), {path:outputPath, format:"flac"});
  assert.equal(fs.readFileSync(outputPath, "utf8"), "complete new audio");
  assert.equal(fs.readFileSync(sourcePath, "utf8"), "original");
  assert.deepEqual(fs.readdirSync(root).sort(), before);
});

test("audio preview does not accept a successful encoder exit without a playable output", async t => {
  const { root, options, services } = makeServices(t, {
    spawnImpl() { return fakeChild(); }
  });
  const sourcePath = path.join(root,"source.wav");
  fs.writeFileSync(sourcePath,"original");
  await assert.rejects(services.processAudioPreview({audioPath:sourcePath,tempoRate:1.25}),/did not produce an audio file/);
  assert.deepEqual(fs.readdirSync(options.previewDir),[]);
  assert.equal(fs.readFileSync(sourcePath,"utf8"),"original");
});

test("audio preview uses strict decoder options so partial success is not presented as full playback", async t => {
  const { root, options, services } = makeServices(t, {
    spawnImpl(_command,args) {
      const strict=args.includes("-xerror") && args[args.indexOf("-abort_on")+1]==="empty_output_stream";
      return fakeChild({code:strict?1:0,stderr:strict?"damaged input":"",onSpawn:()=>fs.writeFileSync(args.at(-1),"partial audio")});
    }
  });
  const sourcePath=path.join(root,"damaged.wav");
  fs.writeFileSync(sourcePath,"source bytes");
  await assert.rejects(services.processAudioPreview({audioPath:sourcePath}),/damaged input/);
  assert.deepEqual(fs.readdirSync(options.previewDir),[]);
  assert.equal(fs.readFileSync(sourcePath,"utf8"),"source bytes");
});

test("audio preview removes any partially created file when the encoder cannot launch", async t => {
  const { root, options, services } = makeServices(t, {
    spawnImpl(_command,args) {
      const child=new EventEmitter();child.stderr=new EventEmitter();
      queueMicrotask(()=>{fs.writeFileSync(args.at(-1),"partial");child.emit("error",new Error("launch failed"));child.emit("close",-2);});
      return child;
    }
  });
  const sourcePath=path.join(root,"source.wav");
  fs.writeFileSync(sourcePath,"original");
  await assert.rejects(services.processAudioPreview({audioPath:sourcePath}),/launch failed/);
  assert.deepEqual(fs.readdirSync(options.previewDir),[]);
});

test("preview rejects a nonempty but truncated WAV even on encoder success", async t => {
  const { root, options, services } = makeServices(t, {
    spawnImpl(_command, args) {
      return fakeChild({ onSpawn: () => fs.writeFileSync(args.at(-1), previewWav().subarray(0, 46)) });
    }
  });
  const audioPath = path.join(root, "input.wav");
  fs.writeFileSync(audioPath, "original");
  await assert.rejects(services.processAudioPreview({ audioPath }), /incomplete|invalid/i);
  assert.deepEqual(fs.readdirSync(options.previewDir), []);
});

test("a busy preview file does not mask the decoder failure and cleanup retries", async t => {
  let output;
  const { root, services } = makeServices(t, {
    spawnImpl(_command, args) {
      output = args.at(-1);
      return fakeChild({ code: 1, stderr: "decoder failed", onSpawn: () => fs.writeFileSync(output, "partial") });
    }
  });
  const audioPath = path.join(root, "source.wav");
  fs.writeFileSync(audioPath, "original");
  const remove = fs.rmSync;
  const busy = t.mock.method(fs, "rmSync", (file, opts) => {
    if (file === output) throw Object.assign(new Error("file locked"), { code: "EBUSY" });
    return remove(file, opts);
  });
  await assert.rejects(services.processAudioPreview({ audioPath }), /decoder failed/);
  services.cleanup();
  assert.ok(fs.existsSync(output));
  busy.mock.restore();
  services.cleanup();
  assert.equal(fs.existsSync(output), false);
});

test('chart export refuses to replace the chart source, stem, or explicit saved session path',async t=>{
 let spawned=0;
 const {root,services}=makeServices(t,{pythonCandidates:[{command:'python3'}],spawnImpl(){spawned++;return fakeChild({stdout:'{"ok":true}'});}});
 const source=path.join(root,'source.wav'),stem=path.join(root,'stem.wav'),session=path.join(root,'session.json');
 for(const file of [source,stem,session])fs.writeFileSync(file,'original');
 const chart={title:'Song',source_path:source,stems:{stems:[{name:'bass',path:stem}]}};
 for(const outputPath of [source,stem,session]){
  await assert.rejects(services.exportChart({chart,format:'json',outputPath,protectedPaths:[session]}),/different destination/);
  assert.equal(fs.readFileSync(outputPath,'utf8'),'original');
 }
 assert.equal(spawned,0);
});
test('chart export rechecks a destination aliased to a protected input during encoding', async t=>{
 let source,destination;
 const {root,services}=makeServices(t,{pythonCandidates:[{command:'python3'}],spawnImpl(_command,args){
  const staged=args.at(-1);
  fs.linkSync(source,destination);
  fs.writeFileSync(staged,'new export');
  return fakeChild({stdout:'{"ok":true}'});
 }});
 source=path.join(root,'source.wav');destination=path.join(root,'chart.txt');
 fs.writeFileSync(source,'original');
 await assert.rejects(services.exportChart({chart:{title:'Song',source_path:source},format:'txt',outputPath:destination}),/different destination/);
 assert.equal(fs.readFileSync(source,'utf8'),'original');
 assert.equal(fs.readFileSync(destination,'utf8'),'original');
 assert.ok(!fs.readdirSync(root).some(name=>name.startsWith('.chordpilot-export-')));
});
test('save session rejects overwriting the source recording or one of its stems',async t=>{
 const {root,services}=makeServices(t);
 const input=path.join(root,'source.wav'),stem=path.join(root,'bass.wav'),alias=path.join(root,'session.json');
 fs.writeFileSync(input,'original');fs.writeFileSync(stem,'stem');fs.linkSync(stem,alias);
 const session={app:'ChordPilot',version:1,audio:{path:input},chart:{stems:{stems:[{name:'bass',path:stem}]}}};
 for(const file of [input,stem,alias])await assert.rejects(services.writeSessionFile(file,session),/different destination/);
 assert.equal(fs.readFileSync(input,'utf8'),'original');assert.equal(fs.readFileSync(stem,'utf8'),'stem');
 assert.equal(fs.readFileSync(alias,'utf8'),'stem');
});
test('cold native reopen detects a replacement recording even when its path still exists',async t=>{
 const {root,services}=makeServices(t);
 const source=path.join(root,'audio.wav'),sessionPath=path.join(root,'saved.json');
 fs.writeFileSync(source,'original audio');
 const hash=require('node:crypto').createHash('sha256').update('original audio').digest('hex');
 fs.writeFileSync(sessionPath,JSON.stringify({app:'ChordPilot',version:1,audio:{path:source},chart:{structure:{analysis:{source_hash:hash}}}}));
 fs.writeFileSync(source,'different audio');
 const wrong=(await services.readSessionFile(sessionPath)).session.audio;
 assert.equal(wrong.exists,false);assert.equal(wrong.url,'');assert.equal(wrong.sourceMismatch,true);
 fs.writeFileSync(source,'original audio');
 const restored=(await services.readSessionFile(sessionPath)).session.audio;
 assert.equal(restored.exists,true);assert.equal(restored.sourceMismatch,false);
});

test("desktop open rejects unrelated and malformed session envelopes before hydrating media", async t=>{
 const {root,services}=makeServices(t);
 const file=path.join(root,'candidate.json');
 for(const candidate of [null,[],{foo:'unrelated'},{app:'another',version:1,audio:{}},{app:'ChordPilot',version:2,chart:{}},
   {app:'ChordPilot',version:1,chart:{bars:[null]}},{app:'ChordPilot',version:1,chart:{bars:'invalid'}},
   {app:'ChordPilot',version:1,ui:[]}]) {
   fs.writeFileSync(file,JSON.stringify(candidate));const before=fs.readFileSync(file);
   await assert.rejects(services.readSessionFile(file),/session data is invalid/i);
   assert.deepEqual(fs.readFileSync(file),before);
 }
 fs.writeFileSync(file,JSON.stringify({audio:{path:path.join(root,'missing.wav')},chart:{stems:{ok:false}}}));
 assert.equal((await services.readSessionFile(file)).session.audio.exists,false);
});

test("native opening a portable web session requires local source relinking and does not trust stale media URLs",async t=>{
 const {root,services}=makeServices(t);
 const file=path.join(root,'portable.json');
 const session={app:'ChordPilot',version:1,audio:{id:'opaque',name:'song.wav',url:'/api/media/opaque',exists:true},chart:{bars:[{start:0}],stems:{ok:true,stems:[{name:'vocals',id:'v',url:'/api/media/v',exists:true}],extra_stems:[{name:'vocals_lead',id:'lead',url:'https://example.invalid/lead.wav',exists:true}]}},ui:{currentTime:12}};
 fs.writeFileSync(file,JSON.stringify(session));const raw=fs.readFileSync(file);
 const {session:opened}=await services.readSessionFile(file);
 assert.equal(opened.audio.exists,false);assert.equal(opened.audio.url,'');assert.equal(opened.audio.id,'opaque');
 assert.equal(opened.chart.stems.stems[0].exists,false);
 assert.equal(opened.chart.stems.extra_stems[0].exists,false);assert.equal(opened.chart.stems.extra_stems[0].url,'');
 assert.equal(opened.ui.currentTime,12);assert.deepEqual(fs.readFileSync(file),raw);
});

test('desktop reopen replaces stale local cover URL and retains chosen approved remote artwork',async t=>{
 const {root,services}=makeServices(t);
 const audio=path.join(root,'song.wav'), coverPath=path.join(root,'cover.jpg'), session=path.join(root,'song.json');
 fs.writeFileSync(audio,'recording');
 const coverUrl='https://coverartarchive.org/release/12345678-1234-1234-1234-123456789abc/front-250';
 const write=async values=>{fs.writeFileSync(session,JSON.stringify({audio:{path:audio,coverPath,...values},chart:{bars:[]}}));return (await services.readSessionFile(session)).session.audio;};
 assert.equal((await write({coverUrl:'file:///old/cover.jpg'})).coverUrl,'');
 fs.writeFileSync(coverPath,'jpg');
 assert.equal((await write({coverUrl,metadataSource:'MusicBrainz'})).coverUrl,coverUrl);
 assert.equal((await write({coverUrl:'https://untrusted.test/track.jpg'})).coverUrl,'test://cover.jpg');
});

test('cover cache rejects placeholders and refreshes an empty generated image',async t=>{
 let coverCalls=0,valid=true;
 const {root,services}=makeServices(t,{spawnImpl(_command,args){
  if(args.includes('-frames:v')){coverCalls++;return fakeChild({onSpawn(){fs.writeFileSync(args.at(-1),valid?'image':'');}});}
  return fakeChild();
 }});
 const audio=path.join(root,'song.wav');fs.writeFileSync(audio,'recording');
 const first=await services.buildAudioPayload(audio);
 assert.ok(first.coverPath);assert.equal(coverCalls,1);
 fs.writeFileSync(first.coverPath,'');
 const refreshed=await services.buildAudioPayload(audio);
 assert.equal(refreshed.coverPath,first.coverPath);assert.equal(coverCalls,2);assert.equal(fs.readFileSync(first.coverPath,'utf8'),'image');
 fs.unlinkSync(first.coverPath);valid=false;
 const noImage=await services.buildAudioPayload(audio);
 assert.equal(noImage.coverUrl,'');assert.equal(fs.existsSync(first.coverPath),false);
 fs.mkdirSync(first.coverPath);
 const blocked=await services.buildAudioPayload(audio);
 assert.equal(blocked.coverUrl,'');assert.ok(fs.statSync(first.coverPath).isDirectory());
});

test('native reopen does not register stale stems when the recording is rewritten during hashing',async t=>{
 const {root,services}=makeServices(t);
 const source=path.join(root,'source.wav'),bass=path.join(root,'bass.wav'),sessionPath=path.join(root,'saved.json');
 fs.writeFileSync(source,'original');fs.writeFileSync(bass,'bass');
 const hash=require('node:crypto').createHash('sha256').update('original').digest('hex');
 fs.writeFileSync(sessionPath,JSON.stringify({app:'ChordPilot',version:1,audio:{path:source,content_sha256:hash},chart:{stems:{ok:true,stems:[{name:'bass',path:bass}]}}}));
 const time=new Date('2026-01-01T00:00:00Z');fs.utimesSync(source,time,time);
 assert.equal((await services.readSessionFile(sessionPath)).session.audio.exists,true);
 const read=fs.createReadStream;
 fs.createReadStream=function(file,...args){
  const stream=read.call(this,file,...args);
  if(file===source)stream.once('end',()=>{fs.writeFileSync(source,'replaced');fs.utimesSync(source,time,time);});
  return stream;
 };
 let result;
 try {result=(await services.readSessionFile(sessionPath)).session;}
 finally {fs.createReadStream=read;}
 assert.equal(result.audio.exists,false);
 assert.equal(result.audio.url,'');
 assert.throws(()=>services.resolveStudySourcePaths(source,['bass']),/unavailable/);
 fs.writeFileSync(source,'original');
 assert.equal((await services.readSessionFile(sessionPath)).session.audio.exists,true);
 assert.deepEqual(services.resolveStudySourcePaths(source,['bass']),{bass});
});

test("native reopen verifies the recording after asynchronous vocal comparisons", async t => {
  const { root, services } = makeServices(t);
  const source = path.join(root, "source.wav"), vocals = path.join(root, "vocals.wav");
  const lead = path.join(root, "lead.wav"), saved = path.join(root, "chart.json");
  fs.writeFileSync(source, "original");
  fs.writeFileSync(vocals, "combined");
  fs.writeFileSync(lead, "isolated");
  const hash = require("node:crypto").createHash("sha256").update("original").digest("hex");
  fs.writeFileSync(saved, JSON.stringify({
    audio: { path: source, content_sha256: hash },
    chart: { title: "Keep me", stems: { ok: true,
      stems: [{ name: "vocals", path: vocals }],
      extra_stems: [{ name: "vocals_lead", path: lead }] } }
  }));
  const open = fs.promises.open;
  let replaced = false;
  t.mock.method(fs.promises, "open", async (file, ...args) => {
    if (file === lead && !replaced) {
      fs.writeFileSync(source, "replaced");
      replaced = true;
    }
    return open(file, ...args);
  });
  const { session } = await services.readSessionFile(saved);
  assert.equal(replaced, true);
  assert.equal(session.chart.title, "Keep me");
  assert.equal(session.audio.exists, false);
  assert.equal(session.audio.url, "");
  assert.throws(() => services.resolveStudySourcePaths(source, ["vocals"]), /unavailable/);
  fs.writeFileSync(source, "original");
  assert.equal((await services.readSessionFile(saved)).session.audio.exists, true);
  assert.deepEqual(services.resolveStudySourcePaths(source, ["vocals"]), { vocals });
});

test("a slow native session hash cannot replace the stem take from a later open",async t=>{
 const {root,services}=makeServices(t);
 const {createSessionFiles}=require("../../src/main/session-files");
 const source=path.join(root,"song.wav"),bassA=path.join(root,"bass-a.wav"),bassB=path.join(root,"bass-b.wav");
 fs.writeFileSync(source,"same recording");fs.writeFileSync(bassA,"old stem");fs.writeFileSync(bassB,"new stem");
 const hash=require("node:crypto").createHash("sha256").update("same recording").digest("hex");
 const paths=[bassA,bassB].map((bass,i)=>{
  const file=path.join(root,`take-${i}.json`);
  fs.writeFileSync(file,JSON.stringify({app:"ChordPilot",version:1,audio:{path:source,content_sha256:hash},
   chart:{title:`take-${i}`,stems:{ok:true,stems:[{name:"bass",path:bass}]}}}));
  return file;
 });
 const sessions=createSessionFiles({dialog:{},getWindow:()=>null,getServices:()=>services,preferencesPath:path.join(root,"prefs.json"),fallbackFolder:root});
 const read=fs.createReadStream;
 let release,started;const ready=new Promise(resolve=>started=resolve);let delayed=false;
 fs.createReadStream=function(file,...args){
  if(file!==source||delayed)return read.call(this,file,...args);
  delayed=true;const stream=new(require("node:stream").PassThrough)();
  release=()=>{release=null;read.call(fs,file,...args).pipe(stream);};started();return stream;
 };
 let first;
 try{
  first=sessions.openPath(paths[0]);await ready;
  const newest=await sessions.openPath(paths[1]);assert.equal(newest.session.chart.title,"take-1");
  assert.deepEqual(services.resolveStudySourcePaths(source,["bass"],{bass:bassB}),{bass:bassB});
  release();await first;
  assert.deepEqual(services.resolveStudySourcePaths(source,["bass"],{bass:bassB}),{bass:bassB});
 }finally{fs.createReadStream=read;if(release)release();if(first)await first.catch(()=>{});}
});

test("a superseded stem separation cannot replace the same-source take opened afterward",async t=>{
 let finish, ready;
 const started = new Promise(resolve => { ready = resolve; });
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(){
  ready();
  const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin={write(){},end(){}};
  finish=()=>{child.stdout.emit("data",Buffer.from(JSON.stringify({ok:true,stems:[{name:"bass",path:bassA}]})));child.emit("close",0);};
  return child;
 }});
 const source=path.join(root,"song.wav"),bassA=path.join(root,"bass-a.wav"),bassB=path.join(root,"bass-b.wav");
 for(const file of [source,bassA,bassB])fs.writeFileSync(file,path.basename(file));
 const saved=path.join(root,"later.json");
 fs.writeFileSync(saved,JSON.stringify({app:"ChordPilot",version:1,audio:{path:source},
  chart:{stems:{ok:true,stems:[{name:"bass",path:bassB}]}}}));
 const old=services.prepareStems({audioPath:source});
 await started;
 await services.readSessionFile(saved);
 assert.deepEqual(services.resolveStudySourcePaths(source,["bass"],{bass:bassB}),{bass:bassB});
 finish();await old;
 assert.deepEqual(services.resolveStudySourcePaths(source,["bass"],{bass:bassB}),{bass:bassB});
});

test("new relink wins over pending same-path analysis without disturbing independent source registrations",async t=>{
 const pending=new Map();
 let ready;
 const started = new Promise(resolve => { ready = resolve; });
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(_cmd,args){
  const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin={write(){},end(){}};
  pending.set(args[2],stem=>{child.stdout.emit("data",Buffer.from(JSON.stringify({stems:{ok:true,stems:[{name:"bass",path:stem}]}})));child.emit("close",0);});
  if (pending.size === 2) ready();
  return child;
 }});
 const files=["old.wav","new.wav","other.wav","saved-bass.wav","stale-bass.wav","other-bass.wav"].map(name=>path.join(root,name));
 for(const file of files)fs.writeFileSync(file,path.basename(file));
 const [oldPath,newPath,otherPath,savedBass,staleBass,otherBass]=files;
 const save=path.join(root,"recover.json");
 fs.writeFileSync(save,JSON.stringify({app:"ChordPilot",version:1,audio:{path:oldPath},chart:{stems:{ok:true,stems:[{name:"bass",path:savedBass}]}}}));
 await services.readSessionFile(save);
 const previous=services.analyze({audioPath:newPath}),independent=services.analyze({audioPath:otherPath});
 await started;
 services.relinkStudySources(oldPath,newPath);
 pending.get(otherPath)(otherBass);await independent;
 pending.get(newPath)(staleBass);await previous;
 assert.deepEqual(services.resolveStudySourcePaths(newPath,["bass"],{bass:savedBass}),{bass:savedBass});
 assert.deepEqual(services.resolveStudySourcePaths(otherPath,["bass"],{bass:otherBass}),{bass:otherBass});
});

test("native session opener rejects a non-array beat grid before returning a chart to the renderer",async t=>{
 const {root,services}=makeServices(t);
 const file=path.join(root,"invalid-grid.json");
 for(const beat_times of [3,"123",{}]){
  const session={app:"ChordPilot",version:1,chart:{bars:[{start:0,chord:"C"}],beat_times}};
  fs.writeFileSync(file,JSON.stringify(session));
  await assert.rejects(services.readSessionFile(file),/session data is invalid/i);
 }
 fs.writeFileSync(file,JSON.stringify({app:"ChordPilot",version:1,chart:{bars:[{start:0,chord:"C"}],beat_times:null}}));
 assert.equal((await services.readSessionFile(file)).session.chart.beat_times,null);
});

test("a fingerprinted study refuses a changed original before invoking the detector and after an in-flight rewrite",async t=>{
 let spawns=0,rewrite=false;
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(){
  spawns++;
  return fakeChild({stdout:JSON.stringify({chord:"C"}),onSpawn(){if(rewrite)fs.writeFileSync(source,"replaced");if(rewrite==="restore"){fs.writeFileSync(source,"original");fs.utimesSync(source,fixedTime,fixedTime);}}});
 }});
 const source=path.join(root,"source.wav"),bass=path.join(root,"bass.wav");
 fs.writeFileSync(bass,"bass");
 const hash=require("node:crypto").createHash("sha256").update("original").digest("hex");
 const request={audioPath:source,sourcePaths:{bass},start:0,end:.5,expectedSourceHash:hash};
 const fixedTime=new Date("2026-01-01T00:00:00Z");
 fs.writeFileSync(source,"replaced");
 await assert.rejects(services.analyzeRange(request),/recording.*match|recording.*changed/i);assert.equal(spawns,0);
 fs.writeFileSync(source,"original");rewrite=true;
 await assert.rejects(services.analyzeRange(request),/recording.*match|recording.*changed/i);assert.equal(spawns,1);
 fs.writeFileSync(source,"original");fs.utimesSync(source,fixedTime,fixedTime);rewrite="restore";
 await assert.rejects(services.analyzeRange(request),/recording.*changed/i);assert.equal(spawns,2);
 rewrite=false;
 assert.equal((await services.analyzeRange(request)).chord,"C");assert.equal(spawns,3);
});

test("fingerprinted full mix preview refuses source replacement before or during encoding",async t=>{
 let spawns=0,rewrite=false;
 const {root,services}=makeServices(t,{ffmpegPath:"ffmpeg",spawnImpl(_cmd,args){
  spawns++;return fakeChild({onSpawn(){if(rewrite)fs.writeFileSync(original,"changed!");fs.writeFileSync(args.at(-1),previewWav());}});
 }});
 const original=path.join(root,"original.wav");
 const expectedSourceHash=require("node:crypto").createHash("sha256").update("original").digest("hex");
 const request={audioPath:original,expectedSourceHash};
 fs.writeFileSync(original,"changed!");
 await assert.rejects(services.processAudioPreview(request),e=>e.code==="SOURCE_UNVERIFIED");
 assert.equal(spawns,0);
 fs.writeFileSync(original,"original");rewrite=true;
 await assert.rejects(services.processAudioPreview(request),e=>e.code==="SOURCE_UNVERIFIED");
 assert.equal(spawns,1);
 fs.writeFileSync(original,"original");rewrite=false;
 assert.ok(await services.processAudioPreview(request));assert.equal(spawns,2);
});

test("every source-dependent analysis rejects swapped original bytes before inference or committing results",async t=>{
 let spawns=0,rewrite=false;
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(_cmd,args){
  spawns++;
  const payload=args.includes("prepare-stems")?{ok:true,stems:[]}:{ok:true,events:[],bars:[]};
  return fakeChild({stdout:JSON.stringify(payload),onSpawn(){if(rewrite)fs.writeFileSync(original,"changed!");}});
 }});
 const original=path.join(root,"original.wav"),stem=path.join(root,"stem.wav");
 fs.writeFileSync(stem,"valid stem");
 const expectedSourceHash=require("node:crypto").createHash("sha256").update("original").digest("hex");
 const base={audioPath:original,expectedSourceHash};
 const calls=[
  ()=>services.analyze(base),
  ()=>services.prepareStems(base),
  ()=>services.analyzeStructure({...base,grid:{duration:2,bars:[{start:0}]}}),
  ()=>services.analyzeDrums({...base,sourcePaths:{drums:stem}}),
  ()=>services.analyzeMelody({...base,sourcePaths:{vocals:stem}})
 ];
 for(const call of calls){
  fs.writeFileSync(original,"changed!");rewrite=false;const count=spawns;
  await assert.rejects(call(),e=>e.code==="SOURCE_UNVERIFIED");assert.equal(spawns,count);
  fs.writeFileSync(original,"original");rewrite=true;
  await assert.rejects(call(),e=>e.code==="SOURCE_UNVERIFIED");assert.equal(spawns,count+1);
  fs.writeFileSync(original,"original");rewrite=false;
  await call();assert.equal(spawns,count+2);
 }
});

test("fingerprinted export never publishes a swapped original or overwrites existing output",async t=>{
 let spawns=0,rewrite=false;
 const {root,services}=makeServices(t,{spawnImpl(_cmd,args){spawns++;return fakeChild({onSpawn(){if(rewrite)fs.writeFileSync(original,"changed!");fs.writeFileSync(args.at(-1),"encoded");}});}});
 const original=path.join(root,"original.wav"),dest=path.join(root,"out.wav");
 const expectedSourceHash=require("node:crypto").createHash("sha256").update("original").digest("hex");
 const request={sourcePath:original,outputPath:dest,format:"wav",expectedSourceHash};
 fs.writeFileSync(dest,"prior export");fs.writeFileSync(original,"changed!");
 await assert.rejects(services.exportAudioTrack(request),e=>e.code==="SOURCE_UNVERIFIED");assert.equal(spawns,0);assert.equal(fs.readFileSync(dest,"utf8"),"prior export");
 fs.writeFileSync(original,"original");rewrite=true;
 await assert.rejects(services.exportAudioTrack(request),e=>e.code==="SOURCE_UNVERIFIED");assert.equal(spawns,1);assert.equal(fs.readFileSync(dest,"utf8"),"prior export");
 fs.writeFileSync(original,"original");rewrite=false;
 await services.exportAudioTrack(request);assert.equal(fs.readFileSync(dest,"utf8"),"encoded");
});

test("same-path stem replacement during range or transcription cannot publish an estimate for the old take",async t=>{
 let changing;
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(){
  return fakeChild({stdout:JSON.stringify({ok:true,chord:"C",events:[]}),onSpawn(){if(changing){const stamp=fs.statSync(changing);fs.writeFileSync(changing,"replaced");fs.utimesSync(changing,stamp.atime,stamp.mtime);}}});
 }});
 const original=path.join(root,"original.wav"),stem=path.join(root,"stem.wav");
 fs.writeFileSync(original,"original");fs.writeFileSync(stem,"old stem");
 const base={audioPath:original};
 for(const call of [
  ()=>services.analyzeRange({...base,sourcePaths:{bass:stem},start:0,end:1}),
  ()=>services.analyzeDrums({...base,sourcePaths:{drums:stem}}),
  ()=>services.analyzeMelody({...base,sourcePaths:{vocals:stem}})
 ]){
  fs.writeFileSync(stem,"old stem");changing=stem;
  await assert.rejects(call(),/selected.*take changed/i);
  changing=null;assert.ok((await call()).ok);
 }
});

test("derived audio encoding refuses an in-flight rewrite even without a saved original fingerprint",async t=>{
 let rewriting=true;
 const {root,services}=makeServices(t,{spawnImpl(_cmd,args){return fakeChild({onSpawn(){
  if(rewriting)fs.writeFileSync(stem,"changed!");
  fs.writeFileSync(args.at(-1),previewWav());
 }});}});
 const stem=path.join(root,"stem.wav"),dest=path.join(root,"out.wav");
 fs.writeFileSync(stem,"old stem");fs.writeFileSync(dest,"prior export");
 await assert.rejects(services.processAudioPreview({audioPath:stem}),/track changed/i);
 fs.writeFileSync(stem,"old stem");
 await assert.rejects(services.exportAudioTrack({sourcePath:stem,outputPath:dest,format:"wav"}),/track changed/i);
 assert.equal(fs.readFileSync(dest,"utf8"),"prior export");
 rewriting=false;
 assert.ok(await services.processAudioPreview({audioPath:stem}));
});

test("timestamp collisions cannot hide same-size rewrites of legacy audio or derived takes", async t => {
  const {root, services} = makeServices(t, {
    pythonCandidates: [{command:"python"}],
    spawnImpl(_cmd, args) {
      return fakeChild({stdout:JSON.stringify({ok:true,events:[]}), onSpawn() {
        fs.writeFileSync(file, "changed!");
        if (args.includes("-i")) fs.writeFileSync(args.at(-1), previewWav());
      }});
    }
  });
  const file = path.join(root, "take.wav");
  fs.writeFileSync(file, "original");
  const stat = fs.statSync, initial = stat(file, {bigint:true});
  t.mock.method(fs, "statSync", (name, opts) =>
    name === file && opts?.bigint ? initial : stat(name, opts));
  const dest = path.join(root, "export.wav");
  fs.writeFileSync(dest, "saved");
  await assert.rejects(services.analyze({audioPath:file}), {code:"SOURCE_UNVERIFIED"});
  fs.writeFileSync(file, "original");
  await assert.rejects(services.analyzeDrums({sourcePaths:{drums:file}}), /take changed/i);
  fs.writeFileSync(file, "original");
  await assert.rejects(services.processAudioPreview({audioPath:file}), /track changed/i);
  fs.writeFileSync(file, "original");
  await assert.rejects(services.exportAudioTrack({sourcePath:file,outputPath:dest}), /track changed/i);
  assert.equal(fs.readFileSync(dest, "utf8"), "saved");
});

test("a take changed while verifying the original never reaches the backend", async t => {
  let runs = 0;
  const {root, services} = makeServices(t, {pythonCandidates:[{command:"python"}],spawnImpl() {
    runs++;
    return fakeChild({stdout:JSON.stringify({ok:true,events:[]})});
  }});
  const audioPath = path.join(root,"original.wav"), stem = path.join(root,"stem.wav");
  fs.writeFileSync(audioPath, "original");
  const base = {audioPath, expectedSourceHash:require("node:crypto").createHash("sha256").update("original").digest("hex")};
  const open = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (file, ...args) => {
    const stream = open(file, ...args);
    if (file === audioPath) stream.once("end", () => {
      if (fs.readFileSync(stem, "utf8") === "take") fs.writeFileSync(stem, "a different take");
    });
    return stream;
  });
  for (const start of [
    () => services.analyzeRange({...base, sourcePaths:{bass:stem}, start:0, end:1}),
    () => services.analyzeDrums({...base, sourcePaths:{drums:stem}}),
    () => services.analyzeMelody({...base, sourcePaths:{vocals:stem}}),
    () => services.analyzeMelody({...base, sourcePaths:{vocals:stem, vocals_lead:path.join(root,"missing.wav")}, melodySource:"vocals_lead"})
  ]) {
    fs.writeFileSync(stem, "take");
    await assert.rejects(start(), /take changed/i);
    assert.equal(runs, 0);
  }
});

test("changing the combined voice during lead comparison cannot turn a duplicate into a solo", async t => {
  let runs = 0;
  const {root,services} = makeServices(t, {pythonCandidates:[{command:"python"}], spawnImpl() {
    runs++;
    return fakeChild({stdout:JSON.stringify({ok:true,events:[]})});
  }});
  const vocals = path.join(root, "mix.wav"), lead = path.join(root, "lead.wav");
  for (const file of [vocals, lead]) fs.writeFileSync(file, "same mix");
  const open = fs.promises.open;
  let swap = true;
  t.mock.method(fs.promises, "open", async (file, ...args) => {
    if (file === lead && swap) {
      swap = false;
      fs.writeFileSync(vocals, "another recording");
    }
    return open(file, ...args);
  });
  const request = {sourcePaths:{vocals, vocals_lead:lead}, melodySource:"vocals_lead"};
  await assert.rejects(services.analyzeMelody(request), /vocals take changed/i);
  assert.equal(runs, 0);
  fs.writeFileSync(vocals, "same mix");
  assert.equal((await services.analyzeMelody(request)).source, "vocals");
});

test("legacy analysis may use the chosen file but must not publish results after an in-flight original rewrite",async t=>{
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(_cmd,args){
  return fakeChild({stdout:JSON.stringify(args.includes("prepare-stems")?{ok:true,stems:[]}:{ok:true,bars:[],events:[]}),onSpawn(){fs.writeFileSync(original,"changed!");}});
 }});
 const original=path.join(root,"original.wav");
 for(const call of [
  ()=>services.analyze({audioPath:original}),
  ()=>services.prepareStems({audioPath:original}),
  ()=>services.analyzeStructure({audioPath:original,grid:{duration:2,bars:[{start:0}]}}),
  ()=>services.analyzeRange({audioPath:original,sourcePaths:{full_mix:original},start:0,end:1})
 ]){
  fs.writeFileSync(original,"original");
  await assert.rejects(call(),e=>e.code==="SOURCE_UNVERIFIED");
 }
});

test("cancelled same-source read cannot discard an earlier successful stem preparation",async t=>{
 let finish, ready;
 const started = new Promise(resolve => { ready = resolve; });
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(){
  ready();
  const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin={write(){},end(){}};
  finish=()=>{child.stdout.emit("data",Buffer.from(JSON.stringify({ok:true,stems:[{name:"bass",path:bass}]})));child.emit("close",0);};return child;
 }});
 const source=path.join(root,"song.wav"),bass=path.join(root,"bass.wav"),saved=path.join(root,"cancelled.json");
 fs.writeFileSync(source,"original");fs.writeFileSync(bass,"bass");
 fs.writeFileSync(saved,JSON.stringify({app:"ChordPilot",version:1,audio:{path:source},chart:{bars:[{start:0}]}}));
 const preparing=services.prepareStems({audioPath:source});
 await started;
 await services.readSessionFile(saved,{shouldCommit:()=>false});
 finish();assert.ok((await preparing).ok);
 assert.deepEqual(services.resolveStudySourcePaths(source,["bass"],{bass}),{bass});
});

test("neutral relink clears both active and quarantined prior associations for that destination",async t=>{
 const {root,services}=makeServices(t);
 const [old,newPath,bass,save]=["old.wav","new.wav","bass.wav","saved.json"].map(name=>path.join(root,name));
 for(const f of [old,newPath,bass])fs.writeFileSync(f,path.basename(f));
 fs.writeFileSync(save,JSON.stringify({app:"ChordPilot",version:1,audio:{path:old,content_sha256:"a".repeat(64)},chart:{stems:{ok:true,stems:[{name:"bass",path:bass}]}}}));
 assert.equal((await services.readSessionFile(save)).session.audio.exists,false);
 services.relinkStudySources(null,old);
 services.relinkStudySources(old,newPath);
 assert.throws(()=>services.resolveStudySourcePaths(newPath,["bass"]),/unavailable/);
});

test("audio chooser refuses a recording replaced while reading its metadata", async t => {
 let song, replaced=false;
 const {root,services}=makeServices(t,{spawnImpl(_cmd,args){
  if(args.includes("ffmetadata"))return fakeChild({stdout:"title=Old take\n",onSpawn(){
   if(!replaced){const stat=fs.statSync(song);fs.writeFileSync(song,"new bytes");fs.utimesSync(song,stat.atime,stat.mtime);replaced=true;}
  }});
  return fakeChild({code:1});
 }});
 song=path.join(root,"song.wav");fs.writeFileSync(song,"old bytes");
 await assert.rejects(services.buildAudioPayload(song),/changed|unverified|choose/i);
 assert.equal(replaced,true);
 const retry=await services.buildAudioPayload(song);
 assert.equal(retry.content_sha256,require("node:crypto").createHash("sha256").update("new bytes").digest("hex"));
});

test("cover cache does not reuse artwork for a same-size replacement with preserved mtime", async t => {
 let song,coverCalls=0;
 const {root,services}=makeServices(t,{spawnImpl(_cmd,args){
  if(args.includes("-frames:v"))return fakeChild({onSpawn(){coverCalls++;fs.writeFileSync(args.at(-1),fs.readFileSync(song));}});
  return fakeChild();
 }});
 song=path.join(root,"song.wav");fs.writeFileSync(song,"art-one");
 const date=new Date("2026-01-01T00:00:00Z");fs.utimesSync(song,date,date);
 const first=await services.buildAudioPayload(song);
 fs.writeFileSync(song,"art-two");fs.utimesSync(song,date,date);
 const second=await services.buildAudioPayload(song);
 assert.notEqual(second.coverPath,first.coverPath);
 assert.equal(coverCalls,2);
 assert.equal(fs.readFileSync(first.coverPath,"utf8"),"art-one");
 assert.equal(fs.readFileSync(second.coverPath,"utf8"),"art-two");
});

test("native verified relink rejects source changed after chooser and preserves newer association", async t=>{
 const {root,services}=makeServices(t);
 const source=path.join(root,"old.wav"),target=path.join(root,"new.wav"),oldBass=path.join(root,"oldbass.wav"),freshBass=path.join(root,"newbass.wav"),saved=path.join(root,"session.json");
 fs.writeFileSync(source,"same bytes");fs.writeFileSync(target,"same bytes");fs.writeFileSync(oldBass,"old bass");fs.writeFileSync(freshBass,"new bass");
 const hash=require("node:crypto").createHash("sha256").update("same bytes").digest("hex");
 const open=async(file,bass)=>{fs.writeFileSync(saved,JSON.stringify({audio:{path:file,content_sha256:hash},chart:{stems:{ok:true,stems:[{name:"bass",path:bass}]}}}));await services.readSessionFile(saved);};
 await open(source,oldBass);await open(target,freshBass);
 fs.writeFileSync(target,"evil bytes");
 await assert.rejects(async()=>services.verifyRelinkStudySources(source,target,hash),/changed|unavailable/);
 assert.equal(services.resolveStudySourcePaths(target,["bass"]).bass,freshBass);
 fs.writeFileSync(target,"same bytes");
 assert.equal(await services.verifyRelinkStudySources(source,target,hash),true);
 assert.equal(services.resolveStudySourcePaths(target,["bass"]).bass,oldBass);
});

test("native analysis cannot publish an old registered take replaced by a different saved session during inference",async t=>{
 let release,entered;
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(){
   const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin={write(){},end(){}};
   release=()=>{child.stdout.emit("data",Buffer.from(JSON.stringify({ok:true,events:[],chord:"N.C."})));child.emit("close",0);};entered();return child;
 }});
 const original=path.join(root,"original.wav"),old=path.join(root,"old.wav"),fresh=path.join(root,"new.wav"),save=path.join(root,"saved.json");
 for(const p of [original,old,fresh])fs.writeFileSync(p,path.basename(p));
 const open=async stem=>{fs.writeFileSync(save,JSON.stringify({audio:{path:original},chart:{stems:{ok:true,stems:["bass","drums","vocals"].map(name=>({name,path:stem}))}}}));await services.readSessionFile(save);};
 for(const call of [
  ()=>services.analyzeRange({audioPath:original,sourcePaths:{bass:old},start:0,end:1,verifyRegisteredSources:true}),
  ()=>services.analyzeDrums({audioPath:original,expectedStemPaths:{drums:old}}),
  ()=>services.analyzeMelody({audioPath:original,expectedStemPaths:{vocals:old}})
 ]){
  await open(old);
  const ready=new Promise(resolve=>entered=resolve);
  const job=call();const rejection=assert.rejects(job,/take changed/i);
  await ready;await open(fresh);release();await rejection;
  assert.equal(services.resolveStudySourcePaths(original,["bass"]).bass,fresh);
 }
});

test("reopening a fingerprinted component rejects same-name same-size replacement without losing saved reviews",async t=>{
 const {root,services}=makeServices(t), song=path.join(root,"song.wav"), drums=path.join(root,"drums.wav"), vocals=path.join(root,"vocals.wav"), saved=path.join(root,"saved.json");
 for(const [file,contents] of [[song,"original"],[drums,"take-one"],[vocals,"voiceone"]])fs.writeFileSync(file,contents);
 const hash=text=>require("node:crypto").createHash("sha256").update(text).digest("hex");
 const review={basis:"historic",events:[{time:.2,instrument:"snare"}]};
 const payload={app:"ChordPilot",version:1,audio:{path:song,content_sha256:hash("original")},chart:{bars:[{start:0,transcription_review:{drums:review}}],stems:{ok:true,stems:[{name:"drums",path:drums,content_sha256:hash("take-one")},{name:"vocals",path:vocals,content_sha256:hash("voiceone")}]},drums:{ok:true,fingerprint:"saved",events:[]},melody:{ok:true,source:"vocals",events:[]}}};
 fs.writeFileSync(saved,JSON.stringify(payload));const original=fs.readFileSync(saved);
 const stamp=fs.statSync(drums);fs.writeFileSync(drums,"take-two");fs.utimesSync(drums,stamp.atime,stamp.mtime);
 const chart=(await services.readSessionFile(saved)).session.chart;
 assert.equal(chart.stems.stems[0].exists,false);assert.equal(chart.stems.stems[0].url,"");
 assert.equal(chart.stems.stems[0].content_sha256,hash("take-one"));assert.equal(chart.drums.stale,true);
 assert.equal(chart.stems.stems[1].exists,true);assert.notEqual(chart.melody.stale,true);
 assert.deepEqual(chart.bars[0].transcription_review.drums,review);
 assert.throws(()=>services.resolveStudySourcePaths(song,["drums"]),/unavailable/i);
 assert.deepEqual(fs.readFileSync(saved),original);
 fs.writeFileSync(drums,"take-one");
 const retry=(await services.readSessionFile(saved)).session.chart;
 assert.equal(retry.stems.stems[0].exists,true);assert.notEqual(retry.drums.stale,true);
 assert.equal(services.resolveStudySourcePaths(song,["drums"]).drums,drums);
});

test("registered component digest remains authoritative after open and before inference",async t=>{
 let spawns=0;
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(){spawns++;return fakeChild({stdout:JSON.stringify({ok:true,events:[]})});}});
 const song=path.join(root,"song.wav"), take=path.join(root,"take.wav"), save=path.join(root,"saved.json");
 const hash=value=>require("node:crypto").createHash("sha256").update(value).digest("hex");
 fs.writeFileSync(song,"song");fs.writeFileSync(take,"take-one");
 fs.writeFileSync(save,JSON.stringify({audio:{path:song},chart:{stems:{ok:true,stems:["bass","drums","vocals"].map(name=>({name,path:take,content_sha256:hash("take-one")}))}}}));
 await services.readSessionFile(save);const before=spawns;
 const stat=fs.statSync(take);fs.writeFileSync(take,"take-two");fs.utimesSync(take,stat.atime,stat.mtime);
 const calls=[
   ()=>services.analyzeRange({audioPath:song,sourcePaths:{bass:take},start:0,end:1,verifyRegisteredSources:true}),
   ()=>services.analyzeDrums({audioPath:song}),
   ()=>services.analyzeMelody({audioPath:song})
 ];
 for(const invoke of calls)await assert.rejects(invoke(),/take changed/i);
 assert.equal(spawns,before);
 fs.writeFileSync(take,"take-one");
 for(const invoke of calls)await invoke();
 assert.equal(spawns,before+3);
});

test("stale tab receipt cannot authorize an already re-registered same-path take",async t=>{
 let spawns=0;
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(){spawns++;return fakeChild({stdout:JSON.stringify({ok:true,events:[]})});}});
 const song=path.join(root,"song.wav"), take=path.join(root,"take.wav"), save=path.join(root,"saved.json");
 const hash=value=>require("node:crypto").createHash("sha256").update(value).digest("hex");
 fs.writeFileSync(song,"song");
 const register=async text=>{fs.writeFileSync(take,text);fs.writeFileSync(save,JSON.stringify({audio:{path:song},chart:{stems:{ok:true,stems:["bass","drums","vocals"].map(name=>({name,path:take,content_sha256:hash(text)}))}}}));await services.readSessionFile(save)};
 await register("take-one"); await register("take-two");
 function requests(receipt){return [
   ()=>services.analyzeRange({audioPath:song,sourcePaths:{bass:take},start:0,end:1,verifyRegisteredSources:true,requestedTakeHashes:{bass:receipt}}),
   ()=>services.analyzeDrums({audioPath:song,expectedStemPaths:{drums:take},requestedTakeHashes:{drums:receipt}}),
   ()=>services.analyzeMelody({audioPath:song,expectedStemPaths:{vocals:take},requestedTakeHashes:{vocals:receipt}})
 ]};
 const before=spawns;
 for(const invoke of requests(hash("take-one")))await assert.rejects(invoke(),/take changed/i);
 assert.equal(spawns,before);
 for(const invoke of requests(hash("take-two")))await invoke();
 assert.equal(spawns,before+3);
});

test("derived track receipt rejects changed bytes before preview or export without invalidating original",async t=>{
 let spawns=0;
 const {root,services}=makeServices(t,{spawnImpl(_cmd,args){spawns++;return fakeChild({onSpawn(){fs.writeFileSync(args.at(-1),previewWav());}});}});
 const take=path.join(root,"take.wav"), output=path.join(root,"output.wav");
 const expectedTrackHash=require("node:crypto").createHash("sha256").update("take-one").digest("hex");
 const calls=[()=>services.processAudioPreview({audioPath:take,expectedTrackHash}),()=>services.exportAudioTrack({sourcePath:take,outputPath:output,format:"wav",expectedTrackHash})];
 fs.writeFileSync(take,"take-two");
 for(const call of calls)await assert.rejects(call(),e=>e.code==="MEDIA_CHANGED");
 assert.equal(spawns,0);
 fs.writeFileSync(take,"take-one");
 const preview=await calls[0]();
 assert.equal(preview.content_sha256,require("node:crypto").createHash("sha256").update(fs.readFileSync(preview.path)).digest("hex"));
 await calls[1]();
 assert.equal(spawns,2);
});

test("a take replaced while hashing the generated preview cannot publish stale audio", async t => {
  let rendered;
  const {root, services} = makeServices(t, {spawnImpl(_cmd, args) {
    rendered = args.at(-1);
    return fakeChild({onSpawn() {fs.writeFileSync(rendered, previewWav());}});
  }});
  const input = path.join(root, "input.wav");
  fs.writeFileSync(input, "take-one");
  const read = fs.createReadStream;
  let swapped = false;
  t.mock.method(fs, "createReadStream", function(file, ...args) {
    const stream = read.call(this, file, ...args);
    if (file === rendered && !swapped) stream.once("end", () => {
      swapped = true;
      fs.writeFileSync(input, "take-two");
    });
    return stream;
  });
  await assert.rejects(services.processAudioPreview({audioPath:input}), {code:"MEDIA_CHANGED"});
  assert.equal(swapped, true);
  assert.equal(fs.existsSync(rendered), false);
  fs.writeFileSync(input, "take-one");
  assert.equal((await services.processAudioPreview({audioPath:input})).path, rendered);
});

test("malformed explicit saved component receipt is not a current historical drum or vocal review",async t=>{
 const {root,services}=makeServices(t);
 const song=path.join(root,"original.wav"), take=path.join(root,"component.wav"), saved=path.join(root,"saved.json");
 fs.writeFileSync(song,"opaque-original");fs.writeFileSync(take,"opaque-take");
 const review={ok:true,fingerprint:"saved-review",events:[]};
 fs.writeFileSync(saved,JSON.stringify({audio:{path:song},chart:{stems:{ok:true,stems:[
   {name:"drums",path:take,content_sha256:"malformed"},
   {name:"vocals",path:take,content_sha256:123}
 ]},drums:review,melody:{...review,source:"vocals"}}}));
 const initial=fs.readFileSync(saved);
 const chart=(await services.readSessionFile(saved)).session.chart;
 assert.deepEqual(chart.stems.stems.map(r=>r.exists),[false,false]);assert.equal(chart.drums.stale,true);assert.equal(chart.melody.stale,true);
 assert.deepEqual(fs.readFileSync(saved),initial);
});

test("cold reopen quarantines a known component rewritten during final original verification",async t=>{
 const {root,services}=makeServices(t),sha=x=>require("node:crypto").createHash("sha256").update(x).digest("hex");
 const song=path.join(root,"song.wav"), drums=path.join(root,"drums.wav"), vocals=path.join(root,"voice.wav"), saved=path.join(root,"saved.json");
 for(const [file,bytes] of [[song,"master"],[drums,"take-one"],[vocals,"voiceone"]])fs.writeFileSync(file,bytes);
 fs.writeFileSync(saved,JSON.stringify({audio:{path:song,content_sha256:sha("master")},chart:{stems:{ok:true,stems:[{name:"drums",path:drums,content_sha256:sha("take-one")},{name:"vocals",path:vocals,content_sha256:sha("voiceone")}]},drums:{ok:true,fingerprint:"historic",events:[]},melody:{ok:true,source:"vocals",events:[]}}}));
 const original=fs.readFileSync(saved),read=fs.createReadStream;
 let changed=false;
 t.mock.method(fs,"createReadStream",function(file,...args){const stream=read.call(this,file,...args);if(file===song&&!changed)stream.once("end",()=>{changed=true;const stat=fs.statSync(drums);fs.writeFileSync(drums,"take-two");fs.utimesSync(drums,stat.atime,stat.mtime)});return stream;});
 const session=(await services.readSessionFile(saved)).session;
 assert.equal(changed,true);assert.equal(session.audio.exists,true);
 assert.equal(session.chart.stems.stems[0].exists,false);assert.equal(session.chart.stems.stems[0].url,"");assert.equal(session.chart.drums.stale,true);
 assert.equal(session.chart.stems.stems[1].exists,true);assert.notEqual(session.chart.melody.stale,true);
 assert.throws(()=>services.resolveStudySourcePaths(song,["drums"]),/unavailable/i);
 assert.deepEqual(fs.readFileSync(saved),original);
 fs.writeFileSync(drums,"take-one");
 const retry=(await services.readSessionFile(saved)).session.chart;
 assert.equal(retry.stems.stems[0].exists,true);assert.notEqual(retry.drums.stale,true);
});

test("desktop reopen preserves manual sections but marks contradictory automatic source metadata stale", async t=>{
  const {root,services}=makeServices(t);
  const {createHash}=require("node:crypto");
  const source=path.join(root,"source.wav"), session=path.join(root,"song.json");
  fs.writeFileSync(source,"current source");
  const sha=createHash("sha256").update("current source").digest("hex");
  const manual=[{id:"m",start:0,end:2,label:"Keep manual"}];
  const payload={app:"ChordPilot",version:1,audio:{path:source,content_sha256:sha},chart:{duration:2,bars:[{start:0,number:1,chord:"N.C."}],structure:{version:1,analysis:{source_hash:"a".repeat(64),segments:[{id:"a",start:0,end:2,role:null,group:"A"}]},manual_segments:manual,stale:false}}};
  fs.writeFileSync(session,JSON.stringify(payload));
  const bytes=fs.readFileSync(session,"utf8");
  const opened=(await services.readSessionFile(session)).session;
  assert.equal(opened.audio.exists,true);
  assert.equal(opened.chart.structure.stale,true);
  assert.deepEqual(opened.chart.structure.manual_segments,manual);
  assert.deepEqual(opened.chart.structure.analysis,payload.chart.structure.analysis);
  assert.equal(fs.readFileSync(session,"utf8"),bytes);
  // The original saved evidence survives; exact matching identity can reopen without a new stale flag.
  payload.chart.structure.analysis.source_hash=sha;fs.writeFileSync(session,JSON.stringify(payload));
  assert.equal((await services.readSessionFile(session)).session.chart.structure.stale,false);
});

test("Passage Lab refuses duplicate physical stem paths but allows distinct identical files",async t=>{
 let spawns=0;
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(){spawns++;return fakeChild({stdout:JSON.stringify({ok:true})});}});
 const original=path.join(root,"source.wav"),stem=path.join(root,"take.wav"),copy=path.join(root,"copy.wav");
 for(const file of [original,stem,copy])fs.writeFileSync(file,"opaque");
 const hard=path.join(root,"hard.wav"),aliases=[stem,path.join(root,".",path.basename(stem))];
 try{fs.linkSync(stem,hard);aliases.push(hard);}catch(_){}
 for(const duplicate of aliases)await assert.rejects(services.analyzeRange({audioPath:original,sourcePaths:{bass:stem,other:duplicate},start:.1,end:.5}),/same audio file/);
 assert.equal(spawns,0);
 await services.analyzeRange({audioPath:original,sourcePaths:{bass:stem,other:copy},start:.1,end:.5});
 assert.equal(spawns,1);
});

test("chart and session export cannot overwrite optional lyric source media",async t=>{
 let spawned=0;
 const {root,services}=makeServices(t,{pythonCandidates:[{command:"python"}],spawnImpl(){spawned++;return fakeChild({stdout:'{"ok":true}'});}});
 const source=path.join(root,"recording.wav"),voice=path.join(root,"optional-vocals.wav");
 fs.writeFileSync(source,"original recording");fs.writeFileSync(voice,"original vocals");
 const chart={bars:[],lyrics:{ok:true,source:"vocals stem",source_path:voice}};
 await assert.rejects(services.exportChart({chart,format:"json",outputPath:voice}),/different destination/);
 await assert.rejects(services.writeSessionFile(voice,{app:"ChordPilot",version:1,audio:{path:source},chart}),/different destination/);
 assert.equal(spawned,0);assert.equal(fs.readFileSync(voice,"utf8"),"original vocals");
});

test('renderer native audio export cannot write to generated lyric input or active preview aliases',async t=>{
 let spawned=0;
 const {root,services}=makeServices(t,{spawnImpl(_command,args){spawned++;fs.writeFileSync(args.at(-1),'new export');return fakeChild({stdout:''});}});
 const input=path.join(root,'mix.wav'),lyric=path.join(root,'lyrics.wav'),preview=path.join(root,'preview.wav'),alias=path.join(root,'alias.wav');
 for(const file of [input,lyric,preview])fs.writeFileSync(file,'original:'+path.basename(file));
 fs.linkSync(preview,alias);
 const state={audio:{path:input},chart:{lyrics:{source_path:lyric}},audioPreview:{path:preview}};
 const {loadScript}=require('./helpers/load-script');
 let destination=lyric,errors=[];
 const api=loadScript('src/renderer/actions.js',['exportAudioTrack'],{
  state, window:{chordPilot:{isWebRuntime:false,exportAudioTrack(source){return services.exportAudioTrack({...source,outputPath:destination,format:'wav'});}}},
  beginLoading:()=>()=>{},setStatus(){},showErrorDialog(_title,message){errors.push(message);}
 });
 for(const target of [lyric,preview,alias]){
  destination=target;await api.exportAudioTrack({path:input,sourcePath:input});
 }
 assert.equal(spawned,0);
 assert.equal(errors.length,3);
 assert.ok(errors.every(error=>/different destination/i.test(error)));
 assert.equal(fs.readFileSync(lyric,'utf8'),'original:lyrics.wav');
 assert.equal(fs.readFileSync(preview,'utf8'),'original:preview.wav');
 assert.equal(fs.readFileSync(alias,'utf8'),'original:preview.wav');
 destination=path.join(root,'new.wav');await api.exportAudioTrack({path:input,sourcePath:input});
 assert.equal(spawned,1);assert.equal(fs.readFileSync(destination,'utf8'),'new export');
});

test("cold native reopen flags generated vocal receipt after same-path replacement, preserves cues and retries", async t=>{
 const {root,services}=makeServices(t),sha=x=>require("node:crypto").createHash("sha256").update(x).digest("hex");
 const audio=path.join(root,"source.wav"), vocal=path.join(root,"vocals.wav"),drum=path.join(root,"drums.wav"),file=path.join(root,"saved.json");
 fs.writeFileSync(audio,"master");fs.writeFileSync(vocal,"voice-one");fs.writeFileSync(drum,"drum-one");
 const lyrics={ok:true,source:"vocals stem",source_path:vocal,source_content_sha256:sha("voice-one"),lines:[{start:0,end:1,text:"opaque auto"}]};
 const bars=[{start:0,lyrics:"opaque auto",lyrics_source:"auto"},{start:1,lyrics:"opaque manual",lyrics_source:"manual"}];
 fs.writeFileSync(file,JSON.stringify({audio:{path:audio,content_sha256:sha("master")},chart:{duration:2,bars,lyrics,stems:{ok:true,stems:[{name:"vocals",path:vocal,content_sha256:sha("voice-one")},{name:"drums",path:drum,content_sha256:sha("drum-one")}]}}}));
 const raw=fs.readFileSync(file);
 fs.writeFileSync(drum,"drum-two");
 assert.notEqual((await services.readSessionFile(file)).session.chart.lyrics.stale,true);
 fs.writeFileSync(vocal,"voice-two");
 const changed=(await services.readSessionFile(file)).session.chart;
 assert.equal(changed.lyrics.stale,true);assert.deepEqual(changed.lyrics.lines,lyrics.lines);assert.deepEqual(changed.bars,bars);
 fs.writeFileSync(vocal,"voice-one");
 assert.notEqual((await services.readSessionFile(file)).session.chart.lyrics.stale,true);
 assert.deepEqual(fs.readFileSync(file),raw);
});

test("session publication rejects a destination linked to an input during its staged write",async t=>{
 const {root,services}=makeServices(t);
 const source=path.join(root,'voice.wav'),dest=path.join(root,'save.json');
 fs.writeFileSync(source,'source-intact');
 const write=fs.writeFileSync;
 const interceptor=t.mock.method(fs,'writeFileSync',(handle,...args)=>{
  const result=write(handle,...args);
  if(typeof handle==='number'&&!fs.existsSync(dest))fs.linkSync(source,dest);
  return result;
 });
 await assert.rejects(services.writeSessionFile(dest,{app:'ChordPilot',version:1,chart:{lyrics:{source_path:source}}}),/different destination/);
 interceptor.mock.restore();
 assert.equal(fs.readFileSync(source,'utf8'),'source-intact');
 assert.equal(fs.readFileSync(dest,'utf8'),'source-intact');
 assert.ok(!fs.readdirSync(root).some(name=>name.endsWith('.part')));
 const next=path.join(root,'new-save.json');
 await services.writeSessionFile(next,{app:'ChordPilot',version:1,chart:{lyrics:{source_path:source}}});
 assert.equal(JSON.parse(fs.readFileSync(next)).chart.lyrics.source_path,source);
});

test("detached generated vocal receipts on native reopen reject observed contradictions and late replacement",async t=>{
 const {root,services}=makeServices(t),sha=x=>require("node:crypto").createHash("sha256").update(x).digest("hex");
 const song=path.join(root,"song.wav"), voice=path.join(root,"detached.wav"), saved=path.join(root,"saved.json");
 fs.writeFileSync(song,"master");fs.writeFileSync(voice,"voiceone");
 const lyrics={ok:true,source:"vocals stem",source_path:voice,source_content_sha256:sha("voiceone"),lines:[{start:0,end:1,text:"opaque"}]};
 const payload={audio:{path:song,content_sha256:sha("master")},chart:{duration:2,bars:[{start:0,lyrics:"opaque"}],lyrics}};
 fs.writeFileSync(saved,JSON.stringify(payload));const original=fs.readFileSync(saved);
 assert.notEqual((await services.readSessionFile(saved)).session.chart.lyrics.stale,true);
 fs.writeFileSync(voice,"voicetwo");
 assert.equal((await services.readSessionFile(saved)).session.chart.lyrics.stale,true);
 fs.writeFileSync(voice,"voiceone");
 const read=fs.createReadStream;let changed=false;
 const mock=t.mock.method(fs,"createReadStream",function(file,...args){const stream=read.call(this,file,...args);if(file===song&&!changed)stream.once("end",()=>{changed=true;const stat=fs.statSync(voice);fs.writeFileSync(voice,"voicetwo");fs.utimesSync(voice,stat.atime,stat.mtime);});return stream;});
 assert.equal((await services.readSessionFile(saved)).session.chart.lyrics.stale,true);
 mock.mock.restore();
 fs.writeFileSync(voice,"voiceone");
 const retry=(await services.readSessionFile(saved)).session.chart;
 assert.notEqual(retry.lyrics.stale,true);assert.deepEqual(retry.lyrics.lines,lyrics.lines);
 fs.unlinkSync(voice); // missing historical detached cache is not evidence of contradictory bytes.
 assert.notEqual((await services.readSessionFile(saved)).session.chart.lyrics.stale,true);
 assert.deepEqual(fs.readFileSync(saved),original);
});

test("reviewed contour service carries live protected paths into final backend publication guard",async t=>{
 let calls=[];
 const {root,services}=makeServices(t,{pythonCandidates:[{command:'python'}],spawnImpl(_command,args){calls.push(args);return fakeChild({stdout:JSON.stringify({ok:true})});}});
 const live=path.join(root,"current source.wav"),other=path.join(root,"preview.wav"),alias=path.join(root,"alias.mid");
 fs.writeFileSync(live,"opaque source");fs.writeFileSync(other,"opaque preview");fs.linkSync(live,alias);
 const payload={sessionPath:path.join(root,"old.json"),contourPath:path.join(root,"old-review.json"),outputPath:alias,track:"melody",protectedPaths:[live,other]};
 await assert.rejects(services.exportReviewedMelodyMidi(payload),/different destination/);
 assert.equal(calls.length,0);
 await services.exportReviewedMelodyMidi({...payload,outputPath:path.join(root,"new.mid")});
 assert.ok(calls[0].includes("--protected-path="+live));assert.ok(calls[0].includes("--protected-path="+other));
 assert.equal(fs.readFileSync(live,"utf8"),"opaque source");assert.equal(fs.readFileSync(alias,"utf8"),"opaque source");
});

test("optional engine names and MusicXML modes are validated before spawning", async t => {
  let calls=[];
  const {root,services}=makeServices(t,{pythonCandidates:[{command:'python'}],spawnImpl(_cmd,args){calls.push(args);return fakeChild({stdout:'{"ok":true,"bars":[]}'});}});
  const audioPath=path.join(root,'original.wav');fs.writeFileSync(audioPath,'recording');
  for(const value of ['../secret.exe',{},null,'']) {
    await assert.rejects(services.analyze({audioPath, options:{chord_engine:value}}),/optional engine/i);
  }
  await assert.rejects(services.exportChart({chart:{title:'song'},format:'musicxml',outputPath:path.join(root,'score.xml'),musicxmlMode:'../secret'}),/MusicXML mode/i);
  assert.equal(calls.length,0);
  await services.analyze({audioPath,options:{chord_engine:'chordmini'}});
  assert.equal(JSON.parse(calls[0][calls[0].indexOf('--options')+1]).chord_engine,'chordmini');
  await services.exportChart({chart:{title:'song'},format:'musicxml',outputPath:path.join(root,'score.xml'),musicxmlMode:'full-score'});
  assert.deepEqual(calls[1].slice(-2),['--musicxml-mode','full-score']);
});

test("optional model failure is redacted and does not retry another interpreter", async t=>{
  let calls=0;
  const {root,services}=makeServices(t,{pythonCandidates:[{command:'python1'},{command:'python2'}],spawnImpl(){calls++;return fakeChild({code:1,stdout:JSON.stringify({ok:false,error_code:'OPTIONAL_ENGINE',error:'Optional engine: private C:\\secret\\model.exe'})});}});
  const audioPath=path.join(root,'test.wav');fs.writeFileSync(audioPath,'bytes');
  await assert.rejects(services.analyze({audioPath,options:{chord_engine:'chordmini'}}),err=>err.code==='OPTIONAL_ENGINE'&&!err.message.includes('secret'));
  assert.equal(calls,1);
});

test("native optional session reopens verified full-mix transcriptions without requiring a structure receipt",async t=>{
  const {root,services}=makeServices(t),sha=bytes=>require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const file=path.join(root,'model.json'),audio=path.join(root,'master.wav'),stem=path.join(root,'drums.wav');
  fs.writeFileSync(audio,'opaque master');fs.writeFileSync(stem,'different stem');
  const digest=sha('opaque master'),track={ok:true,model:'dettato',source:'full mix',source_content_sha256:digest,events:[]};
  for(const structure of [undefined,{analysis:{source_hash:'b'.repeat(64),segments:[]}}]){
    const session={app:'ChordPilot',version:1,audio:{path:audio,content_sha256:digest},chart:{duration:2,bars:[{start:0,chord:'N.C.'}],structure,
      drums:track,melody:{...track,model:'sheetsage2-refined'},stems:{ok:true,stems:[{name:'drums',path:stem,content_sha256:sha('old stem')}]}}};
    await services.writeSessionFile(file,session);
    const original=fs.readFileSync(file);
    const reopened=(await services.readSessionFile(file)).session;
    assert.equal(reopened.audio.exists,true);
    assert.equal(reopened.chart.stems.stems[0].exists,false);
    assert.notEqual(reopened.chart.drums.stale,true);
    assert.notEqual(reopened.chart.melody.stale,true);
    if(structure)assert.equal(reopened.chart.structure.stale,true);
    assert.deepEqual(fs.readFileSync(file),original);
    session.chart.drums={...track,source_content_sha256:'c'.repeat(64)};
    await services.writeSessionFile(file,session);
    assert.equal((await services.readSessionFile(file)).session.chart.drums.stale,true);
  }
});

test("allowlisted optional-engine diagnostics and analyze-range errors are preserved without retrying interpreters", async t=>{
  let calls=0;
  let nextStdout='';
  const {root,services}=makeServices(t,{pythonCandidates:[{command:'python1'},{command:'python2'}],spawnImpl(){
    calls++;
    return fakeChild({code:1,stdout:nextStdout});
  }});
  const audioPath=path.join(root,'test.wav');fs.writeFileSync(audioPath,'bytes');
  for(const msg of [
    'Optional engine: full-recording analysis only; reset analysis start to zero.',
    'Optional engine: MOSS full-song transcription exceeds the supported 420-second source limit.',
    'Optional engine: dettato runner timed out.'
  ]){
    calls=0;
    nextStdout=JSON.stringify({ok:false,error_code:'OPTIONAL_ENGINE',error:msg});
    await assert.rejects(services.analyze({audioPath,options:{chord_engine:'chordmini'}}),err=>err.code==='OPTIONAL_ENGINE_USER'&&err.message===msg);
    assert.equal(calls,1);
  }
  calls=0;
  nextStdout=JSON.stringify({ok:false,error:'Select at least 0.05 seconds within the source duration.'});
  await assert.rejects(services.analyzeRange({audioPath,sourcePaths:{full_mix:audioPath},start:0.1,end:0.2}),/at least 0\.05 seconds/);
  assert.equal(calls,1);
});

test("aborting an in-flight backend call terminates the child and rejects with ABORT_ERR", async t=>{
  let killed=false, onSpawn;
  const spawned=new Promise(resolve=>{onSpawn=resolve;});
  const {EventEmitter}=require('node:events');
  const {root,services}=makeServices(t,{pythonCandidates:[{command:'python1'}],spawnImpl(){
    const child=new EventEmitter();
    child.stdout=new EventEmitter();child.stderr=new EventEmitter();
    child.stdin={write(){},end(){},on(){}};
    child.kill=()=>{killed=true;};
    onSpawn();
    return child;
  }});
  const audioPath=path.join(root,'test.wav');fs.writeFileSync(audioPath,'bytes');
  const controller=new AbortController();
  const pending=services.analyze({audioPath,signal:controller.signal});
  await spawned;
  controller.abort();
  await assert.rejects(pending,err=>err.code==='ABORT_ERR');
  assert.equal(killed,true);
});

test("a late cancellation never signals a completed backend's old PID", t => {
  const cp = require("node:child_process");
  const { signalManagedChild } = require("../../src/runtime/managed-child");
  const child = Object.create(cp.ChildProcess.prototype);
  const taskkill = t.mock.method(cp, "spawnSync", () => ({ status: 0 }));
  Object.assign(child, { pid: 123, exitCode: 0, signalCode: null, kill: t.mock.fn() });
  signalManagedChild(child);
  assert.equal(taskkill.mock.callCount(), 0);
  assert.equal(child.kill.mock.callCount(), 0);
});

test("cancelling analysis releases the runner started by the backend, not just its parent", {timeout:12_000}, async t=>{
  const {root,services}=makeServices(t,{pythonCandidates:[{
    command:process.execPath,
    prefix:["-e",`const src=process.argv[2];
      require("node:child_process").spawn(process.execPath,["-e",
        'const fs=require("node:fs"),src=process.argv[1];process.on("SIGTERM",()=>{});fs.writeFileSync(src+".ready","");const t=setInterval(()=>{if(fs.existsSync(src+".release")){fs.writeFileSync(src+".late","");clearInterval(t);}},10);setTimeout(()=>clearInterval(t),2500).unref();',src],
        {stdio:"ignore"});`]
  }]});
  const src=path.join(root,"source.wav");fs.writeFileSync(src,"test");
  const control=new AbortController();
  const result=services.analyze({audioPath:src,signal:control.signal}).catch(e=>e);
  t.after(()=>{control.abort();services.cleanup();});
  const until=Date.now()+5000;
  while(!fs.existsSync(src+".ready")&&Date.now()<until)await new Promise(r=>setTimeout(r,10));
  assert.ok(fs.existsSync(src+".ready"),"nested local diagnostic worker reached ready");
  control.abort();
  assert.equal((await result).code,"ABORT_ERR");
  fs.writeFileSync(src+".release","");
  await new Promise(r=>setTimeout(r,350));
  assert.equal(fs.existsSync(src+".late"),false,"cancelled model worker must not finish later");
});

test('desktop save rejects invalid envelopes without overwriting a readable existing session', async t=>{
 const {root,services}=makeServices(t),file=path.join(root,'session.json');
 const original={app:'ChordPilot',version:1,chart:{bars:[{start:0,chord:'C'}]}};
 await services.writeSessionFile(file,original);
 const bytes=fs.readFileSync(file);
 for(const invalid of [
  {app:'Other',version:1,chart:{bars:[]}},
  {app:'ChordPilot',version:2},
  {app:'ChordPilot',version:1,chart:{bars:[null]}},
  {app:'ChordPilot',version:1,chart:{beat_times:{}}},
  {app:'ChordPilot',version:1,studies:{}}
 ]) {
  await assert.rejects(services.writeSessionFile(file,invalid),/Session .*data is invalid|Session data is invalid/);
  assert.deepEqual(fs.readFileSync(file),bytes);
 }
 assert.deepEqual((await services.readSessionFile(file)).session.chart.bars,original.chart.bars);
});
