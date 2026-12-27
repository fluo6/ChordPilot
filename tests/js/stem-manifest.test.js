const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { withStemManifest, mixStemPlayers } = require("../../src/renderer/stem-manifest");
const { createChordPilotServices } = require("../../src/runtime/chordpilot-services");
const { createStorage } = require("../../src/web/storage");

const base = ["vocals", "bass", "drums", "other"];
const makeup = ["piano", "guitar", "other_residual"];
const item = (root, name) => ({ name, path: path.join(root, name + ".wav") });
const bundle = (root, extended = false) => ({
  ok: true,
  model: extended ? "htdemucs_6s" : "htdemucs",
  stems: base.map(n => item(root, n)),
  ...(extended ? { extra_stems: makeup.map(n => item(root, n)) } : {})
});
const temp = t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stem-contract-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
};
const expanded = root => ({
  ...bundle(root, true),
  extra_stems: [...makeup, "voice_lead", "voice_choir", "unknown_take"].map(n => item(root, n)),
  manifest: {
    version: 1, lanes: [
      { id: "voice_lead", role: "lead_vocal", parent: "vocals", mode: "component", model: "labelled-fixture" },
      { id: "voice_choir", role: "backing_choir", parent: "vocals", mode: "component" },
      { id: "unknown_take", role: "winds", mode: "solo" }
    ]
  }
});
test("four/six/expanded manifest is additive and does not copy or rewrite source paths", () => {
  const fixtures = [bundle("/original"), bundle("/original", true), expanded("/original")];
  assert.deepEqual(fixtures.map(x => withStemManifest(x).manifest.lanes.length), [4, 7, 10]);
  const sample = fixtures[2], x = withStemManifest(sample);
  assert.equal(x.stems, sample.stems);
  assert.equal(x.extra_stems, sample.extra_stems);
  assert.equal(x.manifest.lanes.find(l => l.id === "voice_lead").role, "lead_vocal");
  assert.equal(x.manifest.lanes.find(l => l.id === "piano").parent, "other");
  assert.equal(x.manifest.lanes.find(l => l.id === "drums").model, "htdemucs_6s");
  assert.equal(x.manifest.lanes.find(l => l.id === "other_residual").role, "residual_accompaniment");
  assert.ok(!JSON.stringify(x.manifest).includes("/original"));
  assert.deepEqual(withStemManifest(x), x);
});
test("desktop saves round-trip legacy and expanded source paths, including an absent optional lane", async t => {
  const root = temp(t);
  const services = createChordPilotServices({ appRoot: root, previewDir: root, makeUrl: p => "file://" + p });
  for (const [i, stems] of [bundle(root), bundle(root, true), expanded(root)].entries()) {
    for (const lane of [...stems.stems, ...(stems.extra_stems || [])]) {
      if (lane.name !== "voice_choir") fs.writeFileSync(lane.path, lane.name);
    }
    const file = path.join(root, i + ".json");
    const legacy = JSON.stringify({ version: 1, chart: { stems } });
    fs.writeFileSync(file, legacy);
    const { session: loaded } = await services.readSessionFile(file);
    assert.equal(fs.readFileSync(file, "utf8"), legacy);
    const saved = path.join(root, i + "-new.json");
    await services.writeSessionFile(saved, loaded);
    const { session: reopened } = await services.readSessionFile(saved);
    assert.deepEqual(reopened.chart.stems.manifest, loaded.chart.stems.manifest);
    assert.deepEqual(reopened.chart.stems.stems.map(l => l.path), stems.stems.map(l => l.path));
    if (i === 2) {
      const gone = reopened.chart.stems.extra_stems.find(l => l.name === "voice_choir");
      assert.equal(gone.path, item(root, "voice_choir").path);
      assert.equal(gone.exists, false);
      assert.ok(reopened.chart.stems.manifest.lanes.some(l => l.id === "voice_choir"));
    }
  }
});
test("web storage retains the dynamic descriptor when normalized optional media disappears", async t => {
  const root = temp(t), storage = createStorage({ root });
  storage.initialize();
  const stems = expanded(root);
  for (const lane of [...stems.stems, ...stems.extra_stems]) fs.writeFileSync(lane.path, lane.name);
  const chart = await storage.normalizeChart({ stems }, { copy: true });
  const gone = chart.stems.extra_stems.find(l => l.name === "voice_choir");
  fs.unlinkSync(storage.resolveMedia(gone.id).path);
  const saved = await storage.saveSession({ app: "ChordPilot", version: 1, chart });
  const open = await storage.openSession(saved.id);
  assert.deepEqual(open.session.chart.stems.manifest, chart.stems.manifest);
  const missing = open.session.chart.stems.extra_stems.find(l => l.name === "voice_choir");
  assert.equal(missing.id, gone.id);
  assert.equal(missing.exists, false);
  assert.ok(!JSON.stringify(open).includes(root));
});
test("active parts replace the combined layer but do not add a second copy or leak a missing lane", () => {
  const m = withStemManifest(expanded("/original"));
  const lanes = m.manifest.lanes.map(l => ({ lane: l, stem: { name: l.id, path: l.id === "guitar" ? "piano.wav" : l.id + ".wav" }, muted: false }));
  lanes.find(p => p.lane.id === "voice_choir").stem.exists = false;
  assert.deepEqual(mixStemPlayers(lanes, null).map(p => p.lane.id),
    ["bass", "drums", "piano", "other_residual", "voice_lead"]);
  assert.deepEqual(mixStemPlayers(lanes, "unknown_take").map(p => p.lane.id), ["unknown_take"]);
  assert.deepEqual(mixStemPlayers(lanes, "voice_choir"), []);
});

test("an explicitly missing lane cannot displace combined accompaniment or solo from a stale path", () => {
  const source = expanded("/original");
  const piano = source.extra_stems.find(stem => stem.name === "piano");
  piano.status = "missing";
  const manifest = withStemManifest(source);
  const byId = new Map([...source.stems, ...source.extra_stems].map(stem => [stem.name, stem]));
  const players = manifest.manifest.lanes.map(lane => ({
    lane, stem: byId.get(lane.id), muted: lane.mode !== "base" && lane.id !== "piano"
  }));

  assert.deepEqual(mixStemPlayers(players, null).map(player => player.lane.id), base);
  assert.deepEqual(mixStemPlayers(players, "piano"), []);
  assert.equal(piano.path, item("/original", "piano").path);
  assert.ok(manifest.manifest.lanes.some(lane => lane.id === "piano"));
});

test("manifest uses the playable row rather than stale duplicate vocal provenance", () => {
  const source={ok:true,stems:[{name:"vocals",path:"mix.wav"}],extra_stems:[
    {name:"vocals_lead",path:"missing.wav",exists:false,model:"imported-original"},
    {name:"vocals_lead",path:"estimate.wav",model:"Karaoke 2 estimate"},
    {name:"vocals_backing",path:"back.wav",model:"Karaoke 2 estimate"}],
    manifest:{version:1,lanes:[{id:"vocals_lead",model:"imported-original",role:"lead_vocal",mode:"solo"}]}};
  const result=withStemManifest(source);
  assert.equal(result.manifest.lanes.find(l=>l.id==="vocals_lead").model,"Karaoke 2 estimate");
  assert.equal(result.manifest.lanes.find(l=>l.id==="vocals_backing").role,"backing_vocal");
  assert.deepEqual(result.extra_stems,source.extra_stems);
});

test("explicit generated lyric receipts follow content, not paths or unrelated stems",()=>{
  const M=require("../../src/renderer/stem-manifest"),a="a".repeat(64),b="b".repeat(64);
  const bundle=(hash,path="voice.wav")=>({ok:true,stems:[{name:"vocals",path,content_sha256:hash},{name:"drums",path:"drum.wav",content_sha256:b}]});
  const original=bundle(a), same=bundle(a,"moved.wav"), different=bundle(b);
  const chart={lyrics:{ok:true,source:"vocals stem",source_content_sha256:a,lines:[]},stems:same,bars:[{lyrics:"opaque manual",lyrics_source:"manual"}]};
  M.updatePreparedTrackReviews(chart,original,same);assert.notEqual(chart.lyrics.stale,true);
  chart.stems=different;M.updatePreparedTrackReviews(chart,same,different);assert.equal(chart.lyrics.stale,true);
  assert.deepEqual(chart.bars,[{lyrics:"opaque manual",lyrics_source:"manual"}]);
  chart.lyrics={ok:true,source:"vocals stem",lines:[]};M.markLyricSourceReview(chart);assert.notEqual(chart.lyrics.stale,true);
  chart.lyrics={ok:true,source:"vocals stem",source_content_sha256:a,lines:[]};chart.stems=undefined;
  M.markLyricSourceReview(chart);assert.notEqual(chart.lyrics.stale,true);
  M.markLyricSourceReview(chart,null,original);assert.equal(chart.lyrics.stale,true);
  chart.lyrics={ok:true,source:"full mix",source_content_sha256:a};
  M.markLyricSourceReview(chart,{content_sha256:a});assert.notEqual(chart.lyrics.stale,true);
  M.markLyricSourceReview(chart,{content_sha256:b});assert.equal(chart.lyrics.stale,true);
});

test("full-mix optional model receipts survive unrelated stem refresh; a different source invalidates them",()=>{
  const M=require("../../src/renderer/stem-manifest");
  const digest="a".repeat(64), other="b".repeat(64);
  const old={stems:[{name:'drums',path:'old',content_sha256:other},{name:'vocals',path:'old-v',content_sha256:other}]};
  const next={stems:[{name:'drums',path:'new',content_sha256:digest},{name:'vocals',path:'new-v',content_sha256:digest}]};
  const make=hash=>({structure:{analysis:{source_hash:hash}}, drums:{ok:true,source:'full mix',model:'dettato',source_content_sha256:digest},melody:{ok:true,source:'full mix',model:'sheetsage2-refined',source_content_sha256:digest}});
  const same=make(digest);M.updatePreparedTrackReviews(same,old,next);assert.equal(same.drums.stale,false);assert.equal(same.melody.stale,false);
  const different=make(other);M.updatePreparedTrackReviews(different,old,next);assert.equal(different.drums.stale,true);assert.equal(different.melody.stale,true);
});

test("current recording receipt takes precedence over historical structure when preparing stems",()=>{
  const M=require('../../src/renderer/stem-manifest');
  const digest='a'.repeat(64),other='b'.repeat(64);
  const make=()=>({structure:{analysis:{source_hash:other}},drums:{ok:true,source:'full mix',model:'dettato',source_content_sha256:digest},melody:{ok:true,source:'full mix',model:'sheetsage2-refined',source_content_sha256:digest}});
  const chart=make(); M.updatePreparedTrackReviews(chart,{}, {}, {content_sha256:digest,exists:true});
  assert.equal(chart.drums.stale,false);assert.equal(chart.melody.stale,false);
  const changed=make(); M.updatePreparedTrackReviews(changed,{}, {}, {content_sha256:other,exists:true});
  assert.equal(changed.drums.stale,true);assert.equal(changed.melody.stale,true);
});

test("a playback URL alias is decoded once even with different saved paths; unrelated locator namespaces stay distinct", () => {
  const row = (name, fields) => ({stem:{name,...fields},lane:{id:name, mode:"base"},muted:false});
  const a=row("vocals",{path:"/old/lead.wav",id:"lead-id",url:"blob:common"});
  const b=row("bass",{path:"/restored/copy.wav",id:"other-id",url:"blob:common"});
  const c=row("drums",{id:"/old/lead.wav",url:"blob:independent"});
  assert.deepEqual(mixStemPlayers([a,b,c],null),[a,c]);
  assert.deepEqual(mixStemPlayers([a,b,c],"bass"),[b],"an explicit solo remains independently addressable");
});

test("a component aliased to a base cannot suppress its own parent or reveal a muted base", () => {
  const row = (id,mode,ref,parent) => ({lane:{id,mode,parent},stem:{name:id,url:"blob:"+ref},muted:false});
  const other=row("other","base","other"),bass=row("bass","base","bass"),piano=row("piano","component","bass","other");
  const residual=row("other_residual","component","residual","other");
  for(const rows of [[other,bass,piano], [piano,other,bass]]) {
    assert.deepEqual(mixStemPlayers(rows,null).map(p=>p.lane.id).sort(),["bass","other"]);
  }
  bass.muted=true;
  assert.deepEqual(mixStemPlayers([other,bass,piano],null),[other]);
  assert.deepEqual(mixStemPlayers([other,bass,piano,residual],null),[residual]);
  assert.deepEqual(mixStemPlayers([other,bass,piano],"piano"),[piano]);
});

test("a restored intermediate locator links equivalent base takes even if its lane loses ordering", () => {
  const row = (id,fields) => ({lane:{id,mode:"base"},stem:{name:id,...fields},muted:false});
  const a=row("bass",{url:"blob:same",path:"/a.wav"}), b=row("guitar",{url:"blob:same",path:"/b.wav"}), c=row("drums",{url:"blob:restored",path:"/b.wav"});
  for (const rows of [[a,b,c],[c,b,a],[a,c,b]]) assert.deepEqual(mixStemPlayers(rows,null),[rows[0]]);
});
