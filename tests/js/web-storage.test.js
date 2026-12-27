const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createStorage } = require("../../src/web/storage");

test("study stems remain associated with one song after storage restart", async (t) => {
  const { root, storage } = await makeStorage(t);
  const input = storage.createTempPath(".wav"); fs.writeFileSync(input, "audio");
  const song = await storage.registerExisting({ sourcePath: input, originalName: "song.wav", kind: "source" });
  const otherSong = await storage.registerExisting({ sourcePath: input, originalName: "song2.wav", kind: "source" });
  const bass = await storage.registerExisting({ sourcePath: input, originalName: "bass.wav", kind: "stem" });
  storage.associateStudyStems(song.id, [{ name: "bass", id: bass.id }]);
  const reopened = createStorage({ root }); reopened.initialize();
  assert.equal(reopened.resolveStudySources(song.id, ["bass"]).bass, storage.resolveMedia(bass.id).path);
  assert.throws(() => reopened.resolveStudySources(otherSong.id, ["bass"]), /unavailable/);
  assert.throws(() => reopened.resolveStudySources(song.id, ["full_mix", "bass"]), /Full Mix/);
  fs.unlinkSync(storage.resolveMedia(bass.id).path);
  assert.throws(() => reopened.resolveStudySources(song.id, ["bass"]), /unavailable/);
});

async function makeStorage(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-storage-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let sequence = 0;
  const storage = createStorage({
    root,
    randomUUID: () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
    now: () => "2026-08-31T12:00:00.000Z"
  });
  await storage.initialize();
  return { root, storage };
}

test("initialize creates only typed data directories", async (t) => {
  const { root } = await makeStorage(t);
  for (const directory of ["media", "generated", "sessions", "cache", "tmp"]) {
    assert.equal(fs.statSync(path.join(root, directory)).isDirectory(), true);
  }
});

test("sessions preserve study result history and reject non-array study payloads", async (t) => {
  const { storage } = await makeStorage(t);
  const studies = [{ id: "s1", name: "Local C", start: 1, end: 2, sources: ["other"], corrected_chord: "C/E", runs: [{ id: "r1", chord: "C", range: [1, 2], sources: ["other"], settings: { song_key: "C" }, input_fingerprints: { other: { sample_sha256: "digest" } } }] }];
  const saved = await storage.saveSession({ app: "ChordPilot", version: 1, studies });
  const reopened = await storage.openSession(saved.id);
  assert.deepEqual(reopened.session.studies, studies);
  assert.throws(() => storage.assertSessionSchema({ app: "ChordPilot", version: 1, studies: {} }), /invalid/);
});

test("sessions round-trip edited chord-event timing, evidence history, and selected event", async (t) => {
  const { storage } = await makeStorage(t);
  const chart = { duration: 2, bars: [{ number: 1, start: 0, chord: "G", chord_events: [
    { start: 0, end: .75, chord: "C", evidence: { detected_notes: ["C"] }, alternatives: [{ chord: "Am", score: .4 }] },
    { start: .75, end: 2, chord: "G", evidence: { detected_notes: ["G"] }, evidence_stale: true,
      evidence_history: [{ start: 1, end: 2, evidence: { detected_notes: ["D"] } }], alternatives: [{ chord: "D", score: .2 }] }
  ] }] };
  const payload = { app: "ChordPilot", version: 1, chart, ui: { selectedIndex: 0, selectedChordEventIndex: 1 }, analysis: { options: { chord_timing: "fixed", chord_grid: "half_beat" } } };
  const saved = await storage.saveSession(payload);
  const reopened = await storage.openSession(saved.id);
  assert.deepEqual(reopened.session.chart, chart);
  assert.equal(reopened.session.ui.selectedChordEventIndex, 1);
  assert.deepEqual(reopened.session.analysis.options, payload.analysis.options);
});

test("session stem names remain semantic names rather than registered filenames", async (t) => {
  const { storage } = await makeStorage(t);
  const input = storage.createTempPath(".wav"); fs.writeFileSync(input, "audio");
  const stem = await storage.registerExisting({ sourcePath: input, originalName: "bass.wav", kind: "stem" });
  const saved = await storage.saveSession({ app: "ChordPilot", version: 1, chart: { stems: { ok: true, stems: [{ ...stem, name: "bass" }] } } });
  const reopened = await storage.openSession(saved.id);
  assert.equal(reopened.session.chart.stems.stems[0].name, "bass");
});

test("commitMedia atomically promotes a temp file and redacts its filesystem path", async (t) => {
  const { root, storage } = await makeStorage(t);
  const tempPath = storage.createTempPath(".wav.part");
  fs.writeFileSync(tempPath, "RIFF");

  const media = await storage.commitMedia({ tempPath, originalName: "  song<>.wav  ", kind: "source" });
  const publicMedia = storage.publicMedia(media.id);

  assert.equal(fs.existsSync(tempPath), false);
  assert.equal(fs.readFileSync(media.path, "utf8"), "RIFF");
  assert.equal(fs.existsSync(`${media.path}.part`), false);
  assert.equal(fs.existsSync(path.join(root, "media", `${media.id}.json`)), true);
  assert.equal(media.name, "song-.wav");
  assert.equal(media.path.startsWith(path.join(root, "media")), true);
  assert.deepEqual(publicMedia, {
    id: media.id,
    kind: "source",
    name: "song-.wav",
    extension: "wav",
    size: 4,
    url: `/api/media/${media.id}`,
    createdAt: "2026-08-31T12:00:00.000Z"
  });
});

test("resolveMedia rejects traversal instead of joining it", async (t) => {
  const { storage } = await makeStorage(t);
  assert.throws(() => storage.resolveMedia("../../etc/passwd"), /Invalid media ID/);
});

test("resolveMedia rejects metadata whose basename escapes the typed directory", async (t) => {
  const { root, storage } = await makeStorage(t);
  const id = "11111111-1111-4111-8111-111111111111";
  fs.writeFileSync(path.join(root, "media", `${id}.json`), JSON.stringify({
    id,
    kind: "source",
    filename: "../../etc/passwd",
    name: "song.wav",
    extension: "wav",
    size: 4,
    createdAt: "2026-08-31T12:00:00.000Z"
  }));

  assert.throws(() => storage.resolveMedia(id), /Stored media metadata is invalid/);
});

test("resolveMedia refuses symlinked metadata records", async (t) => {
  const { root, storage } = await makeStorage(t);
  const id = "33333333-3333-4333-8333-333333333333";
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-storage-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const metadata = path.join(outside, "media.json");
  fs.writeFileSync(metadata, JSON.stringify({
    id,
    kind: "source",
    filename: "song.wav",
    name: "song.wav",
    extension: "wav",
    size: 4,
    createdAt: "2026-08-31T12:00:00.000Z"
  }));
  fs.symlinkSync(metadata, path.join(root, "media", `${id}.json`));

  assert.throws(() => storage.resolveMedia(id), /Stored media metadata is invalid/);
});

test("normalizeChart stores stem references as public opaque media", async (t) => {
  const { root, storage } = await makeStorage(t);
  const stemPath = path.join(root, "tmp", "vocals.wav.part");
  fs.writeFileSync(stemPath, "RIFF");
  const stem = await storage.commitMedia({ tempPath: stemPath, originalName: "vocals.wav", kind: "stem" });

  const chart = await storage.normalizeChart({
    title: "Song",
    stems: { ok: true, stems: [{ ...stem, name: "vocals" }] }
  });

  assert.equal(chart.stems.stems[0].id, stem.id);
  assert.equal(chart.stems.stems[0].url, `/api/media/${stem.id}`);
  assert.equal(chart.stems.stems[0].path, undefined);
  assert.equal(chart.stems.stems[0].name, "vocals");
});

test("saved sessions contain IDs and hydrate public URLs", async (t) => {
  const { storage, root } = await makeStorage(t);
  const source = path.join(root, "tmp", "song.wav.part");
  fs.writeFileSync(source, "RIFF");
  const media = await storage.commitMedia({ tempPath: source, originalName: "song.wav", kind: "source" });
  const saved = await storage.saveSession({ app: "ChordPilot", version: 1, audio: media });
  assert.equal(saved.session.audio.id, media.id);
  assert.equal(saved.session.audio.path, undefined);
  assert.equal(fs.readFileSync(path.join(root, "sessions", `${saved.id}.json`), "utf8").includes(media.path), false);
  assert.equal((await storage.openSession(saved.id)).session.audio.url, `/api/media/${media.id}`);
});

test("hydration keeps server paths non-enumerable and openSession redacts them", async (t) => {
  const { storage, root } = await makeStorage(t);
  const tempPath = path.join(root, "tmp", "song.wav.part");
  fs.writeFileSync(tempPath, "RIFF");
  const media = await storage.commitMedia({ tempPath, originalName: "song.wav", kind: "source" });
  const saved = await storage.saveSession({ app: "ChordPilot", version: 1, audio: media });
  const hydrated = storage.hydrateSession(await storage.normalizeSessionForStorage(saved.session));

  assert.equal(hydrated.audio.path, media.path);
  assert.equal(JSON.stringify(hydrated).includes(media.path), false);
  assert.equal((await storage.openSession(saved.id)).session.audio.path, undefined);
});

test("hydration keeps private paths for preview and stem service inputs without serializing them", async (t) => {
  const { storage, root } = await makeStorage(t);
  const previewTemp = path.join(root, "tmp", "preview.wav.part");
  const stemTemp = path.join(root, "tmp", "vocals.wav.part");
  fs.writeFileSync(previewTemp, "RIFF");
  fs.writeFileSync(stemTemp, "RIFF");
  const preview = await storage.commitMedia({ tempPath: previewTemp, originalName: "preview.wav", kind: "preview" });
  const stem = await storage.commitMedia({ tempPath: stemTemp, originalName: "vocals.wav", kind: "stem" });

  const hydrated = storage.hydrateSession(await storage.normalizeSessionForStorage({
    app: "ChordPilot",
    version: 1,
    audioPreview: { ...preview, stems: { ok: true, stems: [{ ...stem, name: "vocals" }] } },
    chart: { stems: { ok: true, stems: [{ ...stem, name: "vocals" }] } }
  }));

  assert.equal(hydrated.audioPreview.path, preview.path);
  assert.equal(hydrated.audioPreview.stems.stems[0].path, stem.path);
  assert.equal(hydrated.chart.stems.stems[0].path, stem.path);
  assert.equal(JSON.stringify(hydrated).includes(preview.path), false);
  assert.equal(JSON.stringify(hydrated).includes(stem.path), false);
});

test("hydration marks a missing media reference without exposing a path", async (t) => {
  const { storage } = await makeStorage(t);
  const session = await storage.hydrateSession({
    app: "ChordPilot",
    version: 1,
    audio: { id: "22222222-2222-4222-8222-222222222222", name: "missing.wav", extension: "wav", kind: "source" }
  });

  assert.equal(session.audio.exists, false);
  assert.equal(session.audio.path, undefined);
  assert.equal(session.audio.url, undefined);
});

test("session storage strips location metadata while retaining opaque media URLs", async (t) => {
  const { root, storage } = await makeStorage(t);
  const tempPath = path.join(root, "tmp", "song.wav.part");
  const absolutePath = path.join(root, "outside.wav");
  const relativePath = "../outside.wav";
  const fileUri = `file://${absolutePath}`;
  fs.writeFileSync(tempPath, "RIFF");
  const media = await storage.commitMedia({ tempPath, originalName: "song.wav", kind: "source" });

  const saved = await storage.saveSession({
    app: "ChordPilot",
    version: 1,
    audio: media,
    chart: {
      title: "Keep this title",
      lyrics: { source: "manual transcription" },
      bars: [{ evidence: { source: "confidence-model" } }],
      previewSourceUri: fileUri,
      src: relativePath,
      pathToAudio: absolutePath,
      fileLocation: relativePath,
      stems: { directory: absolutePath, stems: [] }
    }
  });
  const opened = await storage.openSession(saved.id);
  const portable = storage.portableSession(saved.id);

  for (const payload of [saved.session, opened.session, portable]) {
    assert.equal(payload.chart.title, "Keep this title");
    assert.equal(payload.chart.lyrics.source, "manual transcription");
    assert.equal(payload.chart.bars[0].evidence.source, "confidence-model");
    assert.equal(JSON.stringify(payload).includes(absolutePath), false);
    assert.equal(JSON.stringify(payload).includes(relativePath), false);
    assert.equal(JSON.stringify(payload).includes(fileUri), false);
  }
  assert.equal(opened.session.audio.url, `/api/media/${media.id}`);
});

test("importSession saves a portable session document", async (t) => {
  const { root, storage } = await makeStorage(t);
  const tempPath = storage.createTempPath(".json.part");
  fs.writeFileSync(tempPath, JSON.stringify({ app: "ChordPilot", version: 1 }));

  const imported = await storage.importSession(tempPath);
  assert.match(imported.id, /^[a-f0-9-]{36}$/);
  assert.equal((await storage.openSession(imported.id)).session.app, "ChordPilot");
});

test("storage operations reject typed directories replaced by symlinks after initialization", async (t) => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-storage-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const validId = "44444444-4444-4444-8444-444444444444";

  for (const directory of ["media", "generated", "sessions", "tmp"]) {
    const { root, storage } = await makeStorage(t);
    const target = path.join(root, directory);
    fs.rmSync(target, { recursive: true, force: true });
    fs.symlinkSync(outside, target);

    if (directory === "sessions") {
      assert.throws(() => storage.listSessions(), /Configured ChordPilot storage is invalid/);
    } else if (directory === "tmp") {
      assert.throws(() => storage.createTempPath(".wav.part"), /Configured ChordPilot storage is invalid/);
    } else {
      assert.throws(() => storage.resolveMedia(validId), /Configured ChordPilot storage is invalid/);
    }
  }
});

test("importSession rejects a symlinked temporary file", async (t) => {
  const { root, storage } = await makeStorage(t);
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-storage-outside-"));
  t.after(() => fs.rmSync(outsideRoot, { recursive: true, force: true }));
  const outside = path.join(outsideRoot, "session.json");
  const tempPath = path.join(root, "tmp", "import.json.part");
  fs.writeFileSync(outside, JSON.stringify({ app: "ChordPilot", version: 1 }));
  fs.symlinkSync(outside, tempPath);

  await assert.rejects(() => storage.importSession(tempPath), /Imported session data is invalid/);
});

test("resolveMedia rejects metadata that maps an ID to another stored file", async (t) => {
  const { root, storage } = await makeStorage(t);
  const firstTemp = path.join(root, "tmp", "first.wav.part");
  const secondTemp = path.join(root, "tmp", "second.wav.part");
  fs.writeFileSync(firstTemp, "RIFF");
  fs.writeFileSync(secondTemp, "WAVE");
  const first = await storage.commitMedia({ tempPath: firstTemp, originalName: "first.wav", kind: "source" });
  const second = await storage.commitMedia({ tempPath: secondTemp, originalName: "second.wav", kind: "source" });
  const metadataPath = path.join(root, "media", `${first.id}.json`);
  const metadata = JSON.parse(fs.readFileSync(metadataPath, "utf8"));
  metadata.filename = path.basename(second.path);
  fs.writeFileSync(metadataPath, JSON.stringify(metadata));

  assert.throws(() => storage.resolveMedia(first.id), /Stored media metadata is invalid/);
});

test("registerExisting removes its staging file when media registration fails", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-web-storage-register-failure-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const temporaryId = "11111111-1111-4111-8111-111111111111";
  const destinationId = "22222222-2222-4222-8222-222222222222";
  let calls = 0;
  const storage = createStorage({
    root,
    randomUUID: () => (++calls === 1 ? temporaryId : destinationId)
  });
  await storage.initialize();
  const sourcePath = path.join(root, "source.wav");
  fs.writeFileSync(sourcePath, "RIFF");
  fs.writeFileSync(path.join(root, "generated", `${destinationId}.wav.part`), "occupied");

  await assert.rejects(
    () => storage.registerExisting({ sourcePath, originalName: "export.wav", kind: "export", copy: false }),
    /Could not store media/
  );
  assert.deepEqual(fs.readdirSync(path.join(root, "tmp")), []);
});

test("storage summary reports only public category counts and bytes", async (t) => {
  const { root, storage } = await makeStorage(t);
  const sourcePath = storage.createTempPath(".wav.part");
  fs.writeFileSync(sourcePath, "SOURCE");
  await storage.commitMedia({ tempPath: sourcePath, originalName: "song.wav", kind: "source" });
  const generatedPath = storage.createTempPath(".wav.part");
  fs.writeFileSync(generatedPath, "MIX");
  await storage.commitMedia({ tempPath: generatedPath, originalName: "mix.wav", kind: "preview" });
  await storage.saveSession({ app: "ChordPilot", version: 1, chart: { title: "Song" } });
  fs.mkdirSync(path.join(root, "cache", "analysis"), { recursive: true });
  fs.mkdirSync(path.join(root, "cache", "torch"), { recursive: true });
  fs.writeFileSync(path.join(root, "cache", "analysis", "result.json"), "12345");
  fs.writeFileSync(path.join(root, "cache", "torch", "model.bin"), "1234567");

  const summary = storage.summary();

  assert.deepEqual(summary, {
    media: { count: 1, bytes: 6 },
    generated: { count: 1, bytes: 3 },
    sessions: { count: 1, bytes: fs.statSync(path.join(root, "sessions", fs.readdirSync(path.join(root, "sessions"))[0])).size },
    analysis: { count: 1, bytes: 5 },
    models: { count: 1, bytes: 7 }
  });
  assert.equal(JSON.stringify(summary).includes(root), false);
});

test("deleteSession removes only the requested session record", async (t) => {
  const { root, storage } = await makeStorage(t);
  const tempPath = storage.createTempPath(".wav.part");
  fs.writeFileSync(tempPath, "AUDIO");
  const media = await storage.commitMedia({ tempPath, originalName: "song.wav", kind: "source" });
  const first = await storage.saveSession({ app: "ChordPilot", version: 1, audio: media });
  const second = await storage.saveSession({ app: "ChordPilot", version: 1, chart: { title: "Keep" } });

  assert.equal(storage.deleteSession(first.id), true);
  assert.equal(storage.deleteSession(first.id), false);
  assert.equal(await storage.openSession(first.id), null);
  assert.equal((await storage.openSession(second.id)).session.chart.title, "Keep");
  assert.equal(fs.readFileSync(media.path, "utf8"), "AUDIO");
  assert.throws(() => storage.deleteSession("../sessions"), /Invalid session ID/);
  assert.equal(fs.existsSync(path.join(root, "media", `${media.id}.json`)), true);
});

test("clearCache removes only the selected derived cache and refuses symlinks", async (t) => {
  const { root, storage } = await makeStorage(t);
  const cache = path.join(root, "cache");
  for (const child of ["decoded", "analysis", "stems", "history", "torch"]) {
    fs.mkdirSync(path.join(cache, child), { recursive: true });
    fs.writeFileSync(path.join(cache, child, `${child}.bin`), child);
  }
  fs.writeFileSync(path.join(root, "media", "keep.wav"), "MEDIA");
  fs.writeFileSync(path.join(root, "sessions", "keep.json"), "SESSION");

  storage.clearCache("analysis");
  for (const child of ["decoded", "analysis", "stems", "history"]) {
    assert.deepEqual(fs.readdirSync(path.join(cache, child)), []);
  }
  assert.equal(fs.readFileSync(path.join(cache, "torch", "torch.bin"), "utf8"), "torch");
  assert.equal(fs.readFileSync(path.join(root, "media", "keep.wav"), "utf8"), "MEDIA");
  assert.equal(fs.readFileSync(path.join(root, "sessions", "keep.json"), "utf8"), "SESSION");

  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-cache-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outside, "model.bin"), "DO NOT DELETE");
  fs.rmSync(path.join(cache, "torch"), { recursive: true });
  fs.symlinkSync(outside, path.join(cache, "torch"));
  assert.throws(() => storage.clearCache("models"), /Configured ChordPilot storage is invalid/);
  assert.equal(fs.readFileSync(path.join(outside, "model.bin"), "utf8"), "DO NOT DELETE");
  assert.throws(() => storage.clearCache("everything"), /Invalid cache scope/);
});

test("managed cache root must remain inside the ChordPilot data root", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-cache-root-"));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "chordpilot-cache-external-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));

  assert.throws(
    () => createStorage({ root, cacheRoot: outside }),
    /outside the ChordPilot data root/
  );
});

test("saving and reopening cannot bring a rejected optional vocal alias back into the web mixer", async t => {
  const {root, storage} = await makeStorage(t);
  const source = path.join(root, "tmp", "rejected.wav");
  fs.writeFileSync(source, "audio");
  const chart = await storage.normalizeChart({stems:{ok:true, stems:[], extra_stems:[
    {name:"vocals_lead", path:source, exists:false, url:""}
  ]}});
  const saved = await storage.saveSession({app:"ChordPilot", version:1, chart});
  const lead = (await storage.openSession(saved.id)).session.chart.stems.extra_stems[0];
  assert.equal(lead.exists, false);
  assert.ok(!lead.url && !lead.id && !lead.path);
});

test("web range analysis associates the first registered take in current order", async t => {
  const {storage} = await makeStorage(t);
  const tmp=storage.createTempPath(".wav");fs.writeFileSync(tmp,"audio");
  const register=(kind,name)=>storage.registerExisting({sourcePath:tmp, originalName:name,kind});
  const song=await register("source","song.wav"), a=await register("stem","a.wav"), b=await register("stem","b.wav");
  for(const rows of [[a,b],[b,a]]){
    storage.associateStudyStems(song.id,rows.map(x=>({id:x.id,name:"bass"})));
    assert.equal(storage.resolveStudySources(song.id,["bass"]).bass,storage.resolveMedia(rows[0].id).path);
  }
});

test("web study registration clears missing or removed alternatives instead of retaining a previous take",async t=>{
  const {storage}=await makeStorage(t);const tmp=storage.createTempPath(".wav");fs.writeFileSync(tmp,"sound");
  const reg=(kind,name)=>storage.registerExisting({sourcePath:tmp,originalName:name,kind});
  const song=await reg("source","mix"),a=await reg("stem","a"),b=await reg("stem","b");
  const row=(x,rest={})=>({id:x.id,name:"bass",...rest});
  const selected=()=>storage.resolveStudySources(song.id,["bass"]).bass;
  storage.associateStudyStems(song.id,[row(a),row(b)]);assert.equal(selected(),storage.resolveMedia(a.id).path);
  storage.associateStudyStems(song.id,[row(a,{exists:false}),row(b)]);assert.equal(selected(),storage.resolveMedia(b.id).path);
  storage.associateStudyStems(song.id,[row(a,{exists:false}),row(b,{status:"missing"})]);assert.throws(selected,/unavailable/);
  storage.associateStudyStems(song.id,[row(b)]);assert.equal(selected(),storage.resolveMedia(b.id).path);
  storage.associateStudyStems(song.id,[]);assert.throws(selected,/unavailable/);
  const bPath=storage.resolveMedia(b.id).path;fs.unlinkSync(bPath);
  storage.associateStudyStems(song.id,[row(b),row(a)]);assert.equal(selected(),storage.resolveMedia(a.id).path);
  fs.writeFileSync(bPath,"sound");storage.associateStudyStems(song.id,[row(b),row(a)]);assert.equal(selected(),bPath);
  assert.throws(()=>storage.associateStudyStems(song.id,[row(b),row(song)]),/unavailable/);
  assert.equal(selected(),bPath);
});

test("a truncated stem cannot supersede a playable take on reopen", async t => {
  const { storage } = await makeStorage(t);
  const sourcePath = storage.createTempPath(".wav");
  fs.writeFileSync(sourcePath, "audio");
  const register = kind => storage.registerExisting({ sourcePath, originalName: "song.wav", kind });
  const song = await register("source"), a = await register("stem"), b = await register("stem");
  const stems = [a, b].map(({ id }) => ({ id, name: "bass" }));
  fs.truncateSync(storage.resolveMedia(a.id).path);
  storage.associateStudyStems(song.id, stems);
  assert.equal(storage.resolveStudySources(song.id, ["bass"]).bass, storage.resolveMedia(b.id).path);
  const saved = await storage.saveSession({ app: "ChordPilot", version: 1, audio: song, chart: { stems: { ok: true, stems } } });
  assert.equal(saved.session.chart.stems.stems[0].exists, false);
  assert.ok(saved.session.chart.stems.stems[1].url);
});

test("an unavailable native bass path leaves the next take usable on web analysis", async t => {
  const { storage } = await makeStorage(t);
  const sourcePath = storage.createTempPath(".wav");
  fs.writeFileSync(sourcePath, "audio");
  const song = await storage.registerExisting({ sourcePath, originalName: "song.wav", kind: "source" });
  const chart = await storage.normalizeChart({ stems: { ok: true, stems: [
    { name: "bass", path: sourcePath + ".gone", exists: false },
    { name: "bass", path: sourcePath, exists: true }
  ] } });
  const [missing, available] = chart.stems.stems;
  assert.ok(!missing.path && !missing.url && !missing.id);
  storage.associateStudyStems(song.id, chart.stems.stems);
  assert.equal(storage.resolveStudySources(song.id, ["bass"]).bass, storage.resolveMedia(available.id).path);
});

test("reopen and playback treat replaced media as unavailable, then restore the same ID without losing chart", async t => {
  const {storage}=await makeStorage(t);
  const tmp=storage.createTempPath(".wav");fs.writeFileSync(tmp,"audio");
  const song=await storage.registerExisting({sourcePath:tmp, originalName:"song.wav",kind:"source"});
  const bass=await storage.registerExisting({sourcePath:tmp,originalName:"bass.wav",kind:"stem"});
  const chart={bars:[{number:1,chord:"C/E"}],stems:{ok:true,stems:[{...bass,name:"bass"}]}};
  const saved=await storage.saveSession({app:"ChordPilot",version:1,audio:song,chart});
  storage.associateStudyStems(song.id,chart.stems.stems);
  for (const media of [song,bass]) {
    const p=storage.resolveMedia(media.id).path;
    const original=fs.readFileSync(p);fs.unlinkSync(p);
    for (const make of [p=>fs.writeFileSync(p,""),p=>fs.mkdirSync(p)]) {
      make(p);
      assert.equal(storage.resolveMedia(media.id),null);
      const reopened=(await storage.openSession(saved.id)).session;
      assert.deepEqual(reopened.chart.bars,chart.bars);
      const row=media===song?reopened.audio:reopened.chart.stems.stems[0];
      assert.equal(row.exists,false);assert.equal(row.url,undefined);
      assert.throws(()=>storage.resolveStudySources(song.id,[media===song?"full_mix":"bass"]),/unavailable/);
      // Neither failed read nor save removes a filesystem placeholder.
      assert.ok(fs.existsSync(p));
      fs.rmSync(p,{recursive:true});
    }
    fs.writeFileSync(p,original);
    const restored=(await storage.openSession(saved.id)).session;
    assert.ok(restored.audio.url);
    assert.ok(restored.chart.stems.stems[0].url);
    assert.equal(storage.resolveStudySources(song.id,[media===song?"full_mix":"bass"])[media===song?"full_mix":"bass"],p);
  }
});

test("zero byte staging files are not committed or registered as media", async t => {
  const {root,storage}=await makeStorage(t);
  const tmp=storage.createTempPath(".wav");fs.writeFileSync(tmp,"");
  await assert.rejects(storage.commitMedia({tempPath:tmp,originalName:"empty.wav",kind:"source"}),/unavailable/);
  await assert.rejects(storage.registerExisting({sourcePath:tmp,originalName:"empty.wav",kind:"stem",copy:false}),/unavailable/);
  assert.ok(fs.existsSync(tmp));
  assert.deepEqual(fs.readdirSync(path.join(root,"media")),[]);
  assert.deepEqual(fs.readdirSync(path.join(root,"generated")),[]);
});

test("HQ accompaniment provenance survives storage while path-like source values remain redacted", async t => {
  const { storage } = await makeStorage(t);
  const label = "other/accompaniment stem";
  const saved = await storage.saveSession({
    app:"ChordPilot",version:1,chart:{bars:[{chord_events:[
      {chord:"Dm7",evidence:{source:label},debug:{cells:[{evidence:{source:label}}]}},
      {chord:"G7",evidence:{source:"private/accompaniment.wav"}},
      {chord:"Cmaj7",evidence:{source:"other/accompaniment stem/private.wav"}}
    ]}]}
  });
  for (const payload of [saved.session,(await storage.openSession(saved.id)).session,storage.portableSession(saved.id)]) {
    const events=payload.chart.bars[0].chord_events;
    assert.equal(events[0].evidence.source,label);
    assert.equal(events[0].debug.cells[0].evidence.source,label);
    assert.equal(events[1].evidence.source,undefined);
    assert.equal(events[2].evidence.source,undefined);
  }
});
test('web session saves and cold reopen retain musical metadata and a verified source hash without native paths',async t=>{
 const {storage,root}=await makeStorage(t);
 const hash=require('node:crypto').createHash('sha256').update('audio').digest('hex');
 const session={app:'ChordPilot',version:1,audio:{name:'F#m.wav',title:'My Song',artist:'Band',album:'Live',genre:'Jazz',track:'3',content_sha256:hash,path:'/private/F#m.wav',metadataUrl:'file:///private/metadata'},chart:{title:'Chart'}};
 const imported=await storage.saveSession(session);
 assert.equal(imported.session.audio.exists,false);
 assert.equal(imported.session.audio.name,'F#m.wav');assert.equal(imported.session.audio.artist,'Band');assert.equal(imported.session.audio.content_sha256,hash);
 assert.equal(imported.session.audio.path,undefined);assert.equal(imported.session.audio.metadataUrl,undefined);
 const temp=path.join(root,'tmp','source.wav');fs.writeFileSync(temp,'audio');
 const media=await storage.commitMedia({tempPath:temp,originalName:'renamed.wav',kind:'source'});
 const linked=await storage.saveSession({...session,audio:{...session.audio,id:media.id}});
 const reopened=await storage.openSession(linked.id);
 assert.equal(reopened.session.audio.exists,true);assert.equal(reopened.session.audio.title,'My Song');
 assert.equal(reopened.session.audio.content_sha256,hash);assert.equal(reopened.session.audio.url,'/api/media/'+media.id);
 assert.equal(JSON.stringify(reopened).includes('/private/'),false);
});
test('web cold reopen detects a replaced recording without deleting saved metadata or chart',async t=>{
 const {storage,root}=await makeStorage(t);
 const temp=path.join(root,'tmp','song.wav');fs.writeFileSync(temp,'original');
 const media=await storage.commitMedia({tempPath:temp,originalName:'song.wav',kind:'source'});
 const hash=require('node:crypto').createHash('sha256').update('original').digest('hex');
 const saved=await storage.saveSession({app:'ChordPilot',version:1,audio:{...media,content_sha256:hash,title:'Song'},chart:{title:'Chart'}});
 const file=storage.resolveMedia(media.id).path;
 fs.writeFileSync(file,'different');
 const wrong=(await storage.openSession(saved.id)).session;
 assert.equal(wrong.audio.exists,false);assert.equal(wrong.audio.url,undefined);assert.equal(wrong.audio.sourceMismatch,true);
 assert.equal(wrong.audio.title,'Song');assert.equal(wrong.chart.title,'Chart');
 fs.writeFileSync(file,'original');
 const restored=(await storage.openSession(saved.id)).session.audio;
 assert.equal(restored.exists,true);assert.equal(restored.url,'/api/media/'+media.id);
});
test("a verified structure-only source fingerprint reaches browser playback without rewriting the session", async t => {
  const {storage} = await makeStorage(t);
  const input = storage.createTempPath(".wav");
  fs.writeFileSync(input, "original");
  const media = await storage.commitMedia({tempPath:input, originalName:"song.wav", kind:"source"});
  const hash = require("node:crypto").createHash("sha256").update("original").digest("hex");
  const saved = await storage.saveSession({app:"ChordPilot", version:1, audio:{id:media.id},
    chart:{structure:{analysis:{source_hash:hash.toUpperCase()}}}});
  assert.equal(saved.session.audio.content_sha256, hash);
  assert.equal((await storage.openSession(saved.id)).session.audio.content_sha256, hash);
  assert.equal(storage.portableSession(saved.id).audio.content_sha256, undefined);
  fs.writeFileSync(storage.resolveMedia(media.id).path, "replaced");
  const wrong = (await storage.openSession(saved.id)).session.audio;
  assert.equal(wrong.exists, false);
  assert.equal(wrong.url, undefined);
});

test('immediate imported session response also refuses mismatching registered audio',async t=>{
 const {storage,root}=await makeStorage(t);
 const temp=path.join(root,'tmp','take.wav');fs.writeFileSync(temp,'wrong');
 const media=await storage.commitMedia({tempPath:temp,originalName:'take.wav',kind:'source'});
 const hash=require('node:crypto').createHash('sha256').update('expected').digest('hex');
 const result=await storage.saveSession({app:'ChordPilot',version:1,audio:{...media,content_sha256:hash},chart:{title:'Original'}});
 assert.equal(result.session.audio.exists,false);assert.equal(result.session.audio.url,undefined);
 assert.equal(result.session.audio.sourceMismatch,true);assert.equal(result.session.chart.title,'Original');
});
test('cancelled import stops before committing a session and cleans its temporary input',async t=>{
 const {storage,root}=await makeStorage(t);
 const input=path.join(root,'tmp','cancelled.json');fs.writeFileSync(input,JSON.stringify({app:'ChordPilot',version:1,chart:{title:'Cancelled'}}));
 await assert.rejects(storage.importSession(input,{shouldCommit:()=>false}),/cancelled/i);
 assert.equal(fs.existsSync(input),false);assert.equal(storage.listSessions().length,0);
});

test('cold reopen preserves only approved online cover art, never native or arbitrary URLs',async t=>{
 const {storage}=await makeStorage(t);
 const coverUrl='https://coverartarchive.org/release/12345678-1234-1234-1234-123456789abc/front-250';
 for(const value of [coverUrl,'file:///private/image.jpg','https://evil.test/track.jpg']){
  const saved=await storage.saveSession({app:'ChordPilot',version:1,audio:{name:'Song.wav',metadataSource:'MusicBrainz',coverUrl:value},chart:{title:'Song'}});
  const result=(await storage.openSession(saved.id)).session.audio;
  assert.equal(result.coverUrl,value===coverUrl?coverUrl:undefined);
 }
});

test('a corrupted media registry or wrong-kind media cannot hide an otherwise valid saved chart',async t=>{
 const {storage,root}=await makeStorage(t);
 const create=async (name,kind)=>{const p=path.join(root,'tmp',name);fs.writeFileSync(p,'media');return storage.commitMedia({tempPath:p,originalName:name,kind});};
 const audio=await create('recording.wav','source'),bass=await create('bass.wav','stem'),cover=await create('cover.jpg','cover');
 const saved=await storage.saveSession({app:'ChordPilot',version:1,audio:{...audio,title:'Preserve me'},chart:{title:'Chart',bars:[],stems:{ok:true,stems:[{...bass,name:'bass'}]}}});
 const bassMeta=path.join(root,'media',bass.id+'.json');
 // Stems can live in generated rather than media; locate registered metadata only.
 const metadata=[bassMeta,path.join(root,'generated',bass.id+'.json')].find(p=>fs.existsSync(p));assert.ok(metadata);
 fs.writeFileSync(metadata,'{bad');
 const reopened=(await storage.openSession(saved.id)).session;
 assert.equal(reopened.chart.title,'Chart');assert.equal(reopened.chart.stems.stems[0].exists,false);
 assert.equal(reopened.chart.stems.stems[0].url,undefined);assert.equal(reopened.audio.exists,true);
 const wrong=await storage.saveSession({app:'ChordPilot',version:1,audio:{id:cover.id,name:'Wrong'},chart:{title:'Portable'}});
 const restored=(await storage.openSession(wrong.id)).session;
 assert.equal(restored.audio.exists,false);assert.equal(restored.audio.url,undefined);
 assert.equal(restored.chart.title,'Portable');
 assert.equal(fs.readFileSync(metadata,'utf8'),'{bad');
});

test('relink still recovers corrupt original registry but rejects a target changed during source verification',async t=>{
 const {storage,root}=await makeStorage(t);
 const create=async(name,kind,bytes)=>{const p=path.join(root,'tmp',name);fs.writeFileSync(p,bytes);return storage.commitMedia({tempPath:p,originalName:name,kind});};
 const original=await create('original.wav','source','original'),target=await create('target.wav','source','original'),bass=await create('bass.wav','stem','bass');
 const hash=require('node:crypto').createHash('sha256').update('original').digest('hex');
 const saved=await storage.saveSession({app:'ChordPilot',version:1,audio:{...original,content_sha256:hash},chart:{bars:[],stems:{ok:true,stems:[{...bass,name:'bass'}]}}});
 const originalPath=storage.resolveMedia(original.id).path,targetPath=storage.resolveMedia(target.id).path;
 fs.writeFileSync(originalPath,'mismatch');
 const read=fs.createReadStream;fs.createReadStream=function(file,...args){
  if(file===originalPath)fs.writeFileSync(targetPath,'changed target after hash');
  return read.call(this,file,...args);
 };
 try {await assert.rejects(storage.relinkSavedStems(saved.id,target.id),/recording.*changed|unavailable/i);}
 finally {fs.createReadStream=read;}
 assert.equal(fs.readFileSync(targetPath,'utf8'),'changed target after hash');
 assert.throws(()=>storage.resolveStudySources(target.id,['bass']),/unavailable/);
 fs.writeFileSync(targetPath,'original');
 const meta=path.join(root,'media',original.id+'.json');fs.writeFileSync(meta,'{bad');
 await storage.relinkSavedStems(saved.id,target.id);
 assert.equal(storage.resolveStudySources(target.id,['bass']).bass,storage.resolveMedia(bass.id).path);
 assert.equal(fs.readFileSync(meta,'utf8'),'{bad');
});

test('session chooser only materializes metadata summaries, not every saved chart and stem payload',async t=>{
 const {storage}=await makeStorage(t);
 const saved=await storage.saveSession({app:'ChordPilot',version:1,audio:{name:'Song.wav'},chart:{title:'Large',bars:Array.from({length:500},(_,i)=>({start:i,chord:'C',debug:{data:'x'.repeat(1024)}}))}});
 const [listed]=storage.listSessions();
 assert.deepEqual(listed,{id:saved.id,createdAt:saved.createdAt,title:'Large',audioName:'Song.wav'});
 assert.ok(JSON.stringify(listed).length<250);
 assert.equal((await storage.openSession(saved.id)).session.chart.bars.length,500);
});

test('portable session media references cannot retain malformed path-like identifiers or names',async t=>{
 const {storage}=await makeStorage(t);
 const pathLike='C:\\private\\original.wav',unknown='11111111-1111-4111-8111-111111111111';
 const saved=await storage.saveSession({app:'ChordPilot',version:1,audio:{id:pathLike,name:pathLike,cover:{id:pathLike,name:pathLike}},chart:{title:'Keep',bars:[],stems:{ok:true,stems:[{id:pathLike,name:'bass'},{id:unknown,name:'vocals'}]}}});
 for(const session of [saved.session,(await storage.openSession(saved.id)).session,storage.portableSession(saved.id)]){
  assert.equal(JSON.stringify(session).includes('private'),false);
  assert.equal(session.audio.name,'original.wav');assert.equal(session.audio.exists,false);
  assert.equal(session.chart.stems.stems[0].id,undefined);
  assert.equal(session.chart.stems.stems[1].id,unknown);
 }
});

test('cold reopen refuses a source rewritten during hashing even with preserved size and mtime',async t=>{
 const {storage,root}=await makeStorage(t);
 const temp=path.join(root,'tmp','original.wav');fs.writeFileSync(temp,'original');
 const media=await storage.commitMedia({tempPath:temp,originalName:'original.wav',kind:'source'});
 const hash=require('node:crypto').createHash('sha256').update('original').digest('hex');
 const saved=await storage.saveSession({app:'ChordPilot',version:1,audio:{...media,content_sha256:hash},chart:{title:'Preserved'}});
 const file=storage.resolveMedia(media.id).path;
 const time=new Date('2026-01-01T00:00:00Z');
 fs.utimesSync(file,time,time);
 const before=fs.statSync(file,{bigint:true});
 const read=fs.createReadStream;
 fs.createReadStream=function(fileName,...args){
  const stream=read.call(this,fileName,...args);
  if(fileName===file)stream.once('end',()=>{
   fs.writeFileSync(file,'replaced');
   fs.utimesSync(file,time,time);
  });
  return stream;
 };
 let reopened;
 try {reopened=(await storage.openSession(saved.id)).session;}
 finally {fs.createReadStream=read;}
 const after=fs.statSync(file,{bigint:true});
 for(const key of ['size','mtimeNs','dev','ino'])assert.equal(after[key],before[key]);
 assert.notEqual(after.ctimeNs,before.ctimeNs);
 assert.equal(fs.readFileSync(file,'utf8'),'replaced');
 assert.equal(reopened.chart.title,'Preserved');
 assert.equal(reopened.audio.exists,false);
 assert.equal(reopened.audio.url,undefined);
 fs.writeFileSync(file,'original');
 assert.equal((await storage.openSession(saved.id)).session.audio.exists,true);
});

test("a stem changed while copying cannot register an ambiguous take or remove the prior receipt",async t=>{
 const {root,storage}=await makeStorage(t);
 const source=path.join(root,"stem.wav");fs.writeFileSync(source,"old take");
 const prior=await storage.registerExisting({sourcePath:source,kind:"stem",originalName:"bass.wav"});
 const before=storage.summary(),copy=fs.copyFileSync;
 let changed=false;
 t.mock.method(fs,"copyFileSync",(from,to,...args)=>{
   copy(from,to,...args);
   if(from===source&&!changed){changed=true;const stat=fs.statSync(source);fs.writeFileSync(source,"new take");fs.utimesSync(source,stat.atime,stat.mtime);}
 });
 await assert.rejects(storage.registerExisting({sourcePath:source,kind:"stem",originalName:"bass.wav"}),/changed/i);
 assert.equal(changed,true);assert.deepEqual(storage.summary(),before);
 assert.deepEqual(fs.readdirSync(path.join(root,"tmp")),[]);
 assert.equal(fs.readFileSync(storage.resolveMedia(prior.id).path,"utf8"),"old take");
 assert.equal(fs.readFileSync(source,"utf8"),"new take");
 const retry=await storage.registerExisting({sourcePath:source,kind:"stem",originalName:"bass.wav"});
 assert.equal(fs.readFileSync(storage.resolveMedia(retry.id).path,"utf8"),"new take");
});

test("web saved review reopen quarantines only a fingerprinted component replaced in place",async t=>{
 const {root,storage}=await makeStorage(t);
 const sha=x=>require("node:crypto").createHash("sha256").update(x).digest("hex");
 const register=async(name,kind,contents)=>{
  const file=path.join(root,name);fs.writeFileSync(file,contents);
  return storage.registerExisting({sourcePath:file,kind,originalName:name});
 };
 const original=await register("song.wav","source","master");
 const drums=await register("drums.wav","stem","take-one"), vocals=await register("vocals.wav","stem","voiceone");
 const review={basis:"historic",events:[{time:.2,instrument:"snare"}]};
 const saved=await storage.saveSession({app:"ChordPilot",version:1,audio:{id:original.id,content_sha256:sha("master")},chart:{bars:[{start:0,transcription_review:{drums:review}}],stems:{ok:true,stems:[{name:"drums",id:drums.id,content_sha256:sha("take-one")},{name:"vocals",id:vocals.id,content_sha256:sha("voiceone")}]},drums:{ok:true,fingerprint:"saved",events:[]},melody:{ok:true,source:"vocals",events:[]}}});
 const songBefore=JSON.stringify(storage.portableSession(saved.id));
 const file=storage.resolveMedia(drums.id).path,stamp=fs.statSync(file);fs.writeFileSync(file,"take-two");fs.utimesSync(file,stamp.atime,stamp.mtime);
 const reopened=(await storage.openSession(saved.id)).session.chart;
 assert.equal(reopened.stems.stems[0].exists,false);assert.equal(reopened.stems.stems[0].url,undefined);
 assert.equal(reopened.stems.stems[0].content_sha256,sha("take-one"));assert.equal(reopened.drums.stale,true);
 assert.equal(reopened.stems.stems[1].exists,true);assert.notEqual(reopened.melody.stale,true);
 assert.deepEqual(reopened.bars[0].transcription_review.drums,review);
 assert.equal(JSON.stringify(storage.portableSession(saved.id)),songBefore);
 fs.writeFileSync(file,"take-one");
 const retry=(await storage.openSession(saved.id)).session.chart;
 assert.equal(retry.stems.stems[0].exists,true);assert.notEqual(retry.drums.stale,true);
});

test("relink never attaches a replaced fingerprinted saved component to the new original",async t=>{
 const {root,storage}=await makeStorage(t),sha=x=>require("node:crypto").createHash("sha256").update(x).digest("hex");
 async function reg(name,kind,bytes){const file=path.join(root,name);fs.writeFileSync(file,bytes);return storage.registerExisting({sourcePath:file,kind,originalName:name});}
 const old=await reg("old.wav","source","master"),target=await reg("target.wav","source","master"),bass=await reg("bass.wav","stem","bass-old"),drums=await reg("drums.wav","stem","drum-old");
 const saved=await storage.saveSession({app:"ChordPilot",version:1,audio:{id:old.id,content_sha256:sha("master")},chart:{stems:{ok:true,stems:[{name:"bass",id:bass.id,content_sha256:sha("bass-old")},{name:"drums",id:drums.id,content_sha256:sha("drum-old")}]}}});
 fs.unlinkSync(storage.resolveMedia(old.id).path);
 fs.writeFileSync(storage.resolveMedia(drums.id).path,"drum-new");
 await storage.relinkSavedStems(saved.id,target.id);
 assert.equal(storage.resolveStudySources(target.id,["bass"]).bass,storage.resolveMedia(bass.id).path);
 assert.throws(()=>storage.resolveStudySources(target.id,["drums"]),/unavailable/);
});

test("a deleted saved session cannot publish stem associations after component verification yields",async t=>{
 const {root,storage}=await makeStorage(t), sha=x=>require("node:crypto").createHash("sha256").update(x).digest("hex");
 async function reg(name,kind,bytes){const file=path.join(root,name);fs.writeFileSync(file,bytes);return storage.registerExisting({sourcePath:file,kind,originalName:name});}
 const old=await reg("old.wav","source","master"),target=await reg("target.wav","source","master"),bass=await reg("bass.wav","stem","bass-old");
 const saved=await storage.saveSession({app:"ChordPilot",version:1,audio:{id:old.id,content_sha256:sha("master")},chart:{stems:{ok:true,stems:[{name:"bass",id:bass.id,content_sha256:sha("bass-old")}]}}});
 fs.unlinkSync(storage.resolveMedia(old.id).path);
 const stemFile=storage.resolveMedia(bass.id).path, read=fs.createReadStream;
 t.mock.method(fs,"createReadStream",function(file,...args){
   const stream=read.call(this,file,...args);
   if(file===stemFile)stream.once("end",()=>storage.deleteSession(saved.id));
   return stream;
 });
 await assert.rejects(storage.relinkSavedStems(saved.id,target.id),/saved session is unavailable/i);
 assert.throws(()=>storage.resolveStudySources(target.id,["bass"]),/unavailable/);
});

test("cancel during saved-component verification leaves destination unassociated and supports clean retry",async t=>{
 const {root,storage}=await makeStorage(t), sha=x=>require("node:crypto").createHash("sha256").update(x).digest("hex");
 async function reg(name,kind,bytes){const file=path.join(root,name);fs.writeFileSync(file,bytes);return storage.registerExisting({sourcePath:file,kind,originalName:name});}
 const old=await reg("old.wav","source","master"),target=await reg("target.wav","source","master"),bass=await reg("bass.wav","stem","bass-old");
 const saved=await storage.saveSession({app:"ChordPilot",version:1,audio:{id:old.id,content_sha256:sha("master")},chart:{stems:{ok:true,stems:[{name:"bass",id:bass.id,content_sha256:sha("bass-old")}]}}});
 fs.unlinkSync(storage.resolveMedia(old.id).path);
 const original=JSON.stringify(storage.portableSession(saved.id));
 let cancelled=false,shouldCancel=true;
 const stemFile=storage.resolveMedia(bass.id).path, read=fs.createReadStream;
 t.mock.method(fs,"createReadStream",function(file,...args){
   const stream=read.call(this,file,...args);
   if(file===stemFile && shouldCancel)stream.once("end",()=>{cancelled=true});
   return stream;
 });
 await storage.relinkSavedStems(saved.id,target.id,{shouldCommit:()=>!cancelled});
 assert.equal(cancelled,true);assert.throws(()=>storage.resolveStudySources(target.id,["bass"]),/unavailable/);
 assert.equal(JSON.stringify(storage.portableSession(saved.id)),original);
 shouldCancel=false;cancelled=false;
 await storage.relinkSavedStems(saved.id,target.id);
 assert.equal(storage.resolveStudySources(target.id,["bass"]).bass,stemFile);
});

test("malformed historical component receipt on disk quarantines its saved review but preserves legacy absent receipt",async t=>{
 const {root,storage}=await makeStorage(t),sha=x=>require("node:crypto").createHash("sha256").update(x).digest("hex");
 const source=path.join(root,"opaque.wav");fs.writeFileSync(source,"opaque");
 const stem=await storage.registerExisting({sourcePath:source,kind:"stem",originalName:"opaque.wav"});
 const saved=await storage.saveSession({app:"ChordPilot",version:1,chart:{stems:{ok:true,stems:[
   {name:"drums",id:stem.id,content_sha256:sha("opaque")},
   {name:"vocals",id:stem.id}
 ]},drums:{ok:true,fingerprint:"old",events:[]},melody:{ok:true,source:"vocals",fingerprint:"legacy",events:[]}}});
 const file=path.join(root,"sessions",saved.id+".json");
 const doc=JSON.parse(fs.readFileSync(file));doc.session.chart.stems.stems[0].content_sha256="broken";
 fs.writeFileSync(file,JSON.stringify(doc));const before=fs.readFileSync(file);
 const chart=(await storage.openSession(saved.id)).session.chart;
 assert.equal(chart.stems.stems[0].exists,false);assert.equal(chart.drums.stale,true);
 assert.equal(chart.stems.stems[1].exists,true);assert.notEqual(chart.melody.stale,true);
 assert.deepEqual(fs.readFileSync(file),before);
});

test("web cold reopen quarantines a verified stem rewritten during final original hash",async t=>{
 const {root,storage}=await makeStorage(t),sha=x=>require("node:crypto").createHash("sha256").update(x).digest("hex");
 async function reg(name,kind,bytes){const f=path.join(root,name);fs.writeFileSync(f,bytes);return storage.registerExisting({sourcePath:f,kind,originalName:name});}
 const audio=await reg("original.wav","source","master"),drums=await reg("d.wav","stem","take-one"),vocals=await reg("v.wav","stem","voiceone");
 const saved=await storage.saveSession({app:"ChordPilot",version:1,audio:{id:audio.id,content_sha256:sha("master")},chart:{stems:{ok:true,stems:[{name:"drums",id:drums.id,content_sha256:sha("take-one")},{name:"vocals",id:vocals.id,content_sha256:sha("voiceone")}]},drums:{ok:true,events:[]},melody:{ok:true,source:"vocals",events:[]}}});
 const original=JSON.stringify(storage.portableSession(saved.id)),song=storage.resolveMedia(audio.id).path,take=storage.resolveMedia(drums.id).path,read=fs.createReadStream;
 let changed=false;
 t.mock.method(fs,"createReadStream",function(file,...args){const stream=read.call(this,file,...args);if(file===song&&!changed)stream.once("end",()=>{changed=true;const stat=fs.statSync(take);fs.writeFileSync(take,"take-two");fs.utimesSync(take,stat.atime,stat.mtime)});return stream;});
 const session=(await storage.openSession(saved.id)).session;
 assert.equal(changed,true);assert.equal(session.audio.exists,true);
 assert.equal(session.chart.stems.stems[0].exists,false);assert.equal(session.chart.stems.stems[0].url,undefined);assert.equal(session.chart.drums.stale,true);
 assert.equal(session.chart.stems.stems[1].exists,true);assert.notEqual(session.chart.melody.stale,true);
 assert.equal(JSON.stringify(storage.portableSession(saved.id)),original);
 fs.writeFileSync(take,"take-one");
 const retry=(await storage.openSession(saved.id)).session.chart;
 assert.equal(retry.stems.stems[0].exists,true);assert.notEqual(retry.drums.stale,true);
});

test("web reopen retains but flags contradictory structure source evidence",async t=>{
  const {root,storage}=await makeStorage(t);
  const {createHash}=require("node:crypto");
  const file=path.join(root,"source.wav");fs.writeFileSync(file,"current source");
  const sha=createHash("sha256").update("current source").digest("hex");
  const audio=await storage.registerExisting({sourcePath:file,kind:"source",originalName:"source.wav"});
  const manual=[{id:"m",start:0,end:2,label:"Keep manual"}];
  const structure={version:1,analysis:{source_hash:"b".repeat(64),segments:[{id:"a",start:0,end:2,role:null,group:"A"}]},manual_segments:manual,stale:false};
  const saved=await storage.saveSession({app:"ChordPilot",version:1,audio:{...audio,content_sha256:sha},chart:{duration:2,bars:[{start:0,number:1,chord:"N.C."}],structure}});
  const before=storage.portableSession(saved.id);
  const reopened=createStorage({root});await reopened.initialize();
  const value=(await reopened.openSession(saved.id)).session;
  assert.equal(value.audio.exists,true);
  assert.equal(value.chart.structure.stale,true);
  assert.deepEqual(value.chart.structure.manual_segments,manual);
  assert.deepEqual(value.chart.structure.analysis,structure.analysis);
  assert.deepEqual(reopened.portableSession(saved.id),before);
});

test("web cold reopen marks generated vocal receipt stale while preserving manual cues and exact retry",async t=>{
 const {root,storage}=await makeStorage(t),sha=x=>require("node:crypto").createHash("sha256").update(x).digest("hex");
 async function reg(name,kind,bytes){const f=path.join(root,name);fs.writeFileSync(f,bytes);return storage.registerExisting({sourcePath:f,kind,originalName:name});}
 const audio=await reg("original.wav","source","master"),vocals=await reg("v.wav","stem","voice-one"),drums=await reg("d.wav","stem","drum-one");
 const lyrics={ok:true,source:"vocals stem",source_content_sha256:sha("voice-one"),lines:[{start:0,end:1,text:"opaque auto"}]};
 const bars=[{start:0,lyrics:"opaque auto",lyrics_source:"auto"},{start:1,lyrics:"opaque manual",lyrics_source:"manual"}];
 const saved=await storage.saveSession({app:"ChordPilot",version:1,audio:{id:audio.id,content_sha256:sha("master")},chart:{duration:2,bars,lyrics,stems:{ok:true,stems:[{name:"drums",id:drums.id,content_sha256:sha("drum-one")},{name:"vocals",id:vocals.id,content_sha256:sha("voice-one")}]}}});
 const raw=JSON.stringify(storage.portableSession(saved.id)),voice=storage.resolveMedia(vocals.id).path;
 fs.writeFileSync(storage.resolveMedia(drums.id).path,"drum-two");
 assert.notEqual((await storage.openSession(saved.id)).session.chart.lyrics.stale,true);
 fs.writeFileSync(voice,"voice-two");
 const changed=(await storage.openSession(saved.id)).session.chart;
 assert.equal(changed.lyrics.stale,true);assert.deepEqual(changed.lyrics.lines,lyrics.lines);assert.deepEqual(changed.bars,bars);
 fs.writeFileSync(voice,"voice-one");
 assert.notEqual((await storage.openSession(saved.id)).session.chart.lyrics.stale,true);
 assert.equal(JSON.stringify(storage.portableSession(saved.id)),raw);
});

test("verified audio registration rejects a changed final staging copy and retains prior media",async t=>{
 const {root,storage}=await makeStorage(t);
 const source=path.join(root,"stem.wav");fs.writeFileSync(source,"old take");
 const prior=await storage.registerExisting({sourcePath:source,kind:"stem",originalName:"bass.wav"});
 const before=storage.summary(),copy=fs.copyFileSync;let changed=false;
 const injected=t.mock.method(fs,"copyFileSync",(from,to,...args)=>{
  copy(from,to,...args);
  if(from!==source&&to.endsWith(".part")&&!changed){
    changed=true;const stat=fs.statSync(to);fs.writeFileSync(to,"bad take");fs.utimesSync(to,stat.atime,stat.mtime);
  }
 });
 await assert.rejects(storage.registerExisting({sourcePath:source,kind:"stem",originalName:"bass.wav"}),/changed/i);
 injected.mock.restore();
 assert.equal(changed,true);assert.deepEqual(storage.summary(),before);
 assert.deepEqual(fs.readdirSync(path.join(root,"tmp")),[]);
 assert.equal(fs.readFileSync(storage.resolveMedia(prior.id).path,"utf8"),"old take");
 assert.equal(fs.readFileSync(source,"utf8"),"old take");
 const retry=await storage.registerExisting({sourcePath:source,kind:"stem",originalName:"bass.wav"});
 assert.equal(fs.readFileSync(storage.resolveMedia(retry.id).path,"utf8"),"old take");
});

test("unpublished uploaded audio is rechecked at final storage publication",async t=>{
 const {root,storage}=await makeStorage(t);
 const temp=storage.createTempPath(".wav");fs.writeFileSync(temp,"old take");
 const before=storage.summary(),copy=fs.copyFileSync;
 const inject=t.mock.method(fs,"copyFileSync",(from,to,...args)=>{
  copy(from,to,...args);
  if(from===temp){const stat=fs.statSync(to);fs.writeFileSync(to,"bad take");fs.utimesSync(to,stat.atime,stat.mtime);}
 });
 await assert.rejects(storage.commitMedia({tempPath:temp,kind:"source",originalName:"song.wav"}),/changed/i);
 inject.mock.restore();
 assert.deepEqual(storage.summary(),before);assert.equal(fs.readFileSync(temp,"utf8"),"old take");
 const record=await storage.commitMedia({tempPath:temp,kind:"source",originalName:"song.wav"});
 assert.equal(fs.readFileSync(storage.resolveMedia(record.id).path,"utf8"),"old take");
 assert.equal(fs.existsSync(temp),false);
});

test("web cold reopen preserves full-mix notes independently of old structure or changed stem receipts",async t=>{
  const {root,storage}=await makeStorage(t),sha=bytes=>require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  const source=path.join(root,'master.wav'),stem=path.join(root,'drums.wav');
  fs.writeFileSync(source,'opaque master');fs.writeFileSync(stem,'different stem');
  const audio=await storage.registerExisting({sourcePath:source,kind:'source',originalName:'master.wav'});
  const drums=await storage.registerExisting({sourcePath:stem,kind:'stem',originalName:'drums.wav'});
  const digest=sha('opaque master'),track={ok:true,model:'dettato',source:'full mix',source_content_sha256:digest,events:[]};
  for(const structure of [undefined,{analysis:{source_hash:'b'.repeat(64),segments:[]}}]){
    const session={app:'ChordPilot',version:1,audio:{id:audio.id,content_sha256:digest},chart:{duration:2,bars:[{start:0,chord:'N.C.'}],structure,
      drums:track,melody:{...track,model:'sheetsage2-refined'},stems:{ok:true,stems:[{name:'drums',id:drums.id,content_sha256:sha('old stem')}]}}};
    const saved=await storage.saveSession(session);
    const cold=createStorage({root});await cold.initialize();
    const reopened=(await cold.openSession(saved.id)).session;
    assert.equal(reopened.audio.exists,true);
    assert.equal(reopened.chart.stems.stems[0].exists,false);
    assert.notEqual(reopened.chart.drums.stale,true);
    assert.notEqual(reopened.chart.melody.stale,true);
    if(structure)assert.equal(reopened.chart.structure.stale,true);
    session.chart.drums={...track,source_content_sha256:'c'.repeat(64)};
    const mismatch=await storage.saveSession(session);
    assert.equal((await cold.openSession(mismatch.id)).session.chart.drums.stale,true);
  }
});

test('portable web session redacts a native review basis source without discarding matching manual events',async t=>{
 const {storage}=await makeStorage(t);
 const {loadScript,plain}=require('./helpers/load-script');
 const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','verifyTranscription','transcriptionReviewStatus','effectiveTranscriptionEvents']);
 const source='C:\\Users\\private-owner\\rehearsal.wav';
 const chart={source_path:source,duration:2,beat_times:[0,.5,1,1.5],analysis_engine:{options:{chord_grid:'bar'}},bars:[{
  start:0,chord:'C',bass_events:[{start:.1,end:1,midi:40,attack_start:.1}]
 }]};
 review.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:.1,end:.9,midi:40}]);
 assert.equal(review.verifyTranscription(chart,chart.bars[0],2,'bass',true),true);
 const original=JSON.stringify(chart);
 const saved=await storage.saveSession({app:'ChordPilot',version:1,chart});
 for(const result of [saved.session,(await storage.openSession(saved.id)).session,storage.portableSession(saved.id)]){
  assert.equal(JSON.stringify(result).includes('private-owner'),false);
  assert.equal(review.transcriptionReviewStatus(result.chart,result.chart.bars[0],2,'bass'),'Verified');
  assert.deepEqual(plain(review.effectiveTranscriptionEvents(result.chart,result.chart.bars[0],2,'bass').map(n=>[n.start,n.end,n.midi])),[[.1,.9,40]]);
 }
 assert.equal(JSON.stringify(chart),original);
});
test('portable redaction never turns a mismatched native source or redacted review options into a valid basis',async t=>{
 const {storage}=await makeStorage(t);
 const {loadScript}=require('./helpers/load-script');
 const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionReviewStatus']);
 for(const mode of ['changed','missing','nested']){
  const chart={source_path:'/private-owner/a.wav',duration:2,analysis_engine:{options:{chord_grid:'bar',...(mode==='nested'?{model_path:'/private-owner/model.bin'}:{})}},
    bars:[{start:0,bass_events:[{start:.1,end:1,midi:40}]}]};
  review.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:.1,end:.9,midi:40}]);
  if(mode==='changed')chart.source_path='/private-owner/b.wav';
  if(mode==='missing')delete chart.source_path;
  const saved=await storage.saveSession({app:'ChordPilot',version:1,chart});
  const result=storage.portableSession(saved.id);
  assert.equal(JSON.stringify(result).includes('private-owner'),false);
  assert.equal(review.transcriptionReviewStatus(result.chart,result.chart.bars[0],2,'bass'),'Needs review');
  assert.equal(result.chart.bars[0].transcription_review.bass.events[0].end,.9);
 }
});
test('verification JSON containing nested private location metadata is quarantined rather than falsely validated',async t=>{
 const {storage}=await makeStorage(t);
 const chart={duration:2,bars:[{start:0,transcription_review:{bass:{
  basis:'historic',events:[],verified:{at:'2026-12-27',events:JSON.stringify([{start:0,end:1,midi:40,source_path:'/private-owner/bass.wav'}])}
 }}}]};
 const saved=await storage.saveSession({app:'ChordPilot',version:1,chart});
 const result=storage.portableSession(saved.id);
 assert.equal(JSON.stringify(result).includes('private-owner'),false);
 assert.equal(result.chart.bars[0].transcription_review.bass.basis,'historic');
 assert.notEqual(result.chart.bars[0].transcription_review.bass.verified.events,chart.bars[0].transcription_review.bass.verified.events);
});
