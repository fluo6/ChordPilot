const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript, plain } = require("./helpers/load-script");
const StemManifest = require("../../src/renderer/stem-manifest");
const noop = () => {};
const missing = () => { throw Error("Choose an audio file before applying audio preview."); };
const source = path => ({ path, url: path });
const preview = path => ({ ...source("preview-" + path), tempoRate: 1 });

function previewSession() {
  const state = {};
  const master = { currentTime: 0, paused: true, pause(){this.paused=true;},removeAttribute(){this.src="";} };
  const calls = [], errors = [];
  const bridge = {
    async processAudio({ audioPath }) {
      calls.push(audioPath);
      if (audioPath === "old.wav") missing();
      return preview(audioPath);
    },
    async chooseAudio() { return source("selected.wav"); }
  };
  function open(path) {
    state.audio = source(path);
    state.chart = { key_offset: 2, bars: [] };
    state.audioPreview = null;
    state.audioPreviewBusy = false;
    master.src = path;
  }
  open("old.wav");
  const api = loadScript("src/renderer/actions.js", ["applyAudioPreview", "resetAudioPreview", "analyzeAudio", "applyAnalyzedChart"], {
    state, StemManifest, elements: { audioPlayer: master, analyzeBtn: {} }, window: { chordPilot: bridge },
    hasChart: () => true, syncMetaToState: noop, ensureChartKeyState: noop, ensureChartTempoState: noop,
    tuningSemitones: () => 0, audioTempoRate: () => 1, tuningCents: () => 0, beginLoading: () => noop,
    updateAudioPreviewState: noop, setStatus: noop, setMediaPlaybackRate: noop, renderStems: noop,
    applyPlaybackRate: noop, updateProjectIdentity: noop, renderSourceInfo: noop,
    showErrorDialog: (_, message) => errors.push(message)
  });
  return { state, master, calls, errors, bridge, open, api };
}

test("late preview completion cannot replace another project's media or clear its active preview", async () => {
  const { state, master, errors, bridge, open, api } = previewSession();
  const pending = [];
  bridge.processAudio = () => new Promise(resolve => pending.push(resolve));
  const first = api.applyAudioPreview();
  open("new.wav");
  const second = api.applyAudioPreview();
  pending[0](preview("old.wav"));
  await first;
  assert.equal(master.src, "new.wav");
  assert.equal(state.audioPreview, null);
  assert.equal(state.audioPreviewBusy, true);
  pending[1](preview("new.wav"));
  await second;
  assert.equal(master.src, "preview-new.wav");
  assert.equal(state.audioPreviewBusy, false);
  assert.deepEqual(errors, []);
});

test("reset invalidates an in-flight preview even when source and chart stay the same", async () => {
  const { state, master, bridge, api } = previewSession();
  let finish;
  bridge.processAudio = () => new Promise(resolve => { finish = resolve; });
  state.audioPreview = preview("old.wav");
  const job = api.applyAudioPreview();
  api.resetAudioPreview();
  finish(preview("old.wav"));
  await job;
  assert.equal(master.src, "old.wav");
  assert.equal(state.audioPreview, null);
  assert.equal(state.audioPreviewBusy, false);
});

test("late preview failure after session change cannot relink or show a stale error", async () => {
  const { state, bridge, errors, api, open } = previewSession();
  let relinks = 0;
  bridge.chooseAudio = async () => { relinks++; return null; };
  const old = api.applyAudioPreview();
  open("new.wav");
  await old;
  assert.equal(relinks, 0);
  assert.deepEqual(errors, []);
  assert.equal(state.audio.path, "new.wav");
});

test("a file chosen after switching projects cannot relink the new session", async () => {
  const { state, bridge, errors, api, open } = previewSession();
  let selected;
  const choosing = new Promise(started => {
    bridge.chooseAudio = () => new Promise(resolve => { selected = resolve; started(); });
  });
  const old = api.applyAudioPreview();
  await choosing;
  open("new.wav");
  selected(source("old-picked.wav"));
  await old;
  assert.equal(state.audio.path, "new.wav");
  assert.deepEqual(errors, []);
});

test("switch after relink success but before awaited retry cannot process a new project", async () => {
  const { state, master, calls, errors, open, api } = previewSession();
  api.context.updateProjectIdentity = () => queueMicrotask(() => open("new.wav"));
  await api.applyAudioPreview();
  assert.deepEqual(calls, ["old.wav"]);
  assert.equal(state.audio.path, "new.wav");
  assert.equal(master.src, "new.wav");
  assert.equal(state.audioPreview, null);
  assert.deepEqual(errors, []);
});

test("same-project relink deliberately retries using the selected source", async () => {
  const { state, master, calls, errors, api } = previewSession();
  const chart = state.chart;
  await api.applyAudioPreview();
  assert.deepEqual(calls, ["old.wav", "selected.wav"]);
  assert.equal(state.audio.path, "selected.wav");
  assert.equal(state.chart, chart);
  assert.equal(master.src, "preview-selected.wav");
  assert.equal(state.audioPreviewBusy, false);
  assert.deepEqual(errors, []);
});

test("a rejected relink chooser reports its failure only in the initiating session", async () => {
  for (const switched of [false, true]) {
    const { state, errors, bridge, open, api } = previewSession();
    bridge.chooseAudio = async () => {
      if (switched) open("other.wav");
      throw Error("Cannot open selected file");
    };
    await api.applyAudioPreview();
    assert.deepEqual(errors, switched ? [] : ["Cannot open selected file"]);
    assert.equal(state.audioPreviewBusy, false);
  }
});

test("full reanalysis restores the original clock and rebuilds the mixer once", async () => {
  const { api, state, master, errors } = previewSession();
  state.audioPreview = { ...preview("old.wav"), tempoRate: .5 };
  master.src = state.audioPreview.url;
  master.currentTime = 8;
  let rebuilds = 0;
  Object.assign(api.context, {
    elements: { audioPlayer: master, analysisModeInput: { value: "fast" } },
    window: { chordPilot: { analyze: async () => ({ bars: [{ chord: "C" }], tempo: 120 }) } },
    clearLog: noop, openEditorPanel: noop, appendLog: noop, addJob: noop, setAnalysisActive: noop,
    collectAnalysisOptions: () => ({}), preserveMelodyAnalysis: noop, renderMeta: noop, renderBars: noop,
    renderStems: () => rebuilds++, chartKeyText: () => "C", finishJob: noop, renderHome: noop
  });
  await api.analyzeAudio();
  assert.deepEqual(errors, []);
  assert.equal(state.audioPreview, null);
  assert.equal(master.src, state.audio.url);
  assert.equal(master.currentTime, 4);
  assert.equal(rebuilds, 1);
});

const vocal = path => ({ name: "vocals", ...source(path) });
const lead = path => ({ name: "vocals_lead", ...source(path) });
const transformed = row => ({ ...row, ...preview(row.path), source_path: row.path });
function mixer(state) {
  return loadScript("src/renderer/stems.js", ["createStemPlayers"], {
    state, elements: { audioPlayer: { paused: true } }, appendLog: noop, window: {},
    Audio: class { constructor(url) { this.src = url; } pause() {} }
  });
}

for (const first of [{ ...vocal("gone.wav"), exists: false }, { name: "vocals", path: "headless.wav" }]) {
  test(`preview skips ${first.path} and renders only the first playable row per lane`, async () => {
    const bundle = {
      ok: true, stems: [first, vocal("canonical.wav"), vocal("duplicate.wav")],
      extra_stems: [lead("lead.wav"), vocal("extra-duplicate.wav")]
    };
    const state = { chart: { stems: bundle }, stemPlayers: [] };
    const calls = [];
    const api = loadScript("src/renderer/actions.js", ["audioPreviewStemSources", "processAudioPreviewBundle"], {
      state, StemManifest, window: { chordPilot: { async processAudio({ audioPath }) {
        calls.push(audioPath);
        return preview(audioPath);
      } } }
    });
    state.audioPreview = await api.processAudioPreviewBundle("mix.wav", api.audioPreviewStemSources(), 2, 1);
    assert.equal(mixer(state).createStemPlayers(bundle), true);
    assert.deepEqual(plain(state.stemPlayers.map(p => p.audio.src)), ["preview-canonical.wav", "preview-lead.wav"]);
    assert.deepEqual(calls, ["mix.wav", "canonical.wav", "lead.wav"]);
  });
}

test("changed optional source drops that preview, changed primary source falls back to the mix", () => {
  const base = vocal("combined.wav");
  const state = { stemPlayers: [], audioPreview: { stems: { ok: true,
    stems: [base, lead("old.wav")].map(transformed)
  } } };
  const player = mixer(state);
  assert.equal(player.createStemPlayers({ ok: true, stems: [base], extra_stems: [lead("new.wav")] }), true);
  assert.deepEqual(plain(state.stemPlayers.map(p => p.audio.src)), ["preview-combined.wav"]);
  assert.equal(player.createStemPlayers({ ok: true, stems: [vocal("new-combined.wav")] }), false);
});

test("a later duplicate cannot reactivate a stale optional preview after reanalysis", () => {
  const base = vocal("combined.wav"), oldLead = lead("old.wav");
  const bundle = { ok: true, stems: [base], extra_stems: [lead("new.wav"), oldLead] };
  const state = { stemPlayers: [], audioPreview: { stems: { ok: true,
    stems: [base, oldLead].map(transformed)
  } } };
  const player = mixer(state);
  player.createStemPlayers(bundle);
  assert.deepEqual(plain(state.stemPlayers.map(p => p.audio.src)), ["preview-combined.wav"]);
  state.audioPreview = null;
  player.createStemPlayers(bundle);
  assert.deepEqual(plain(state.stemPlayers.map(p => p.audio.src)), ["combined.wav", "new.wav"]);
});

test("lane metadata follows the playable take over a path-only duplicate", () => {
  const rows = [
    { name: "vocals_lead", path: "legacy.wav", model: "original" },
    { ...lead("lead.wav"), model: "Karaoke 2 estimate" }
  ];
  const bundle = { ok: true, stems: [], extra_stems: rows };
  assert.equal(StemManifest.withStemManifest(bundle).manifest.lanes[0].model, "Karaoke 2 estimate");
});

for (const [name, absent] of [["native save imported into web",null],["unregistered original", {path:"old.wav",exists:false}]]) {
  test(`explicit preview on a chart with ${name} offers file choice without rendering the missing source`,async()=>{
    const {state,calls,errors,api,bridge}=previewSession();state.audio=absent;
    let choices=0;bridge.chooseAudio=async()=>{choices++;return source("restored.wav");};
    await api.applyAudioPreview({silentMissingSource:true});
    assert.equal(choices,0);assert.deepEqual(calls,[]);
    await api.applyAudioPreview();
    assert.equal(choices,1);assert.deepEqual(calls,["restored.wav"]);assert.deepEqual(errors,[]);
    assert.equal(state.audio.path,"restored.wav");assert.equal(state.audioPreview.path,"preview-restored.wav");
  });
}
test("only a missing web source triggers relink, not a failed encoder",async()=>{
  for (const code of ["MEDIA_NOT_FOUND","INTERNAL_ERROR"]) {
    const {calls,errors,api,bridge}=previewSession();let choices=0;
    bridge.chooseAudio=async()=>{choices++;return null;};
    bridge.processAudio=async()=>{calls.push(code);throw Object.assign(new Error("Operation failed"),{code});};
    await api.applyAudioPreview();
    assert.deepEqual(calls,[code]);assert.equal(choices,code==="MEDIA_NOT_FOUND"?1:0);
    assert.deepEqual(errors,code==="MEDIA_NOT_FOUND"?[]:["Operation failed"]);
  }
});

test("relink preserves the source cursor through cancellation and a new preview", async () => {
  const { state, bridge, master, api } = previewSession();
  state.audio = null;
  state.unlinkedSourceTime = 10;
  Object.defineProperty(master, "src", { set() { this.currentTime = 0; } });
  bridge.chooseAudio = async () => null;
  await api.applyAudioPreview();
  assert.equal(state.unlinkedSourceTime, 10);
  bridge.chooseAudio = async () => source("restored.wav");
  api.context.audioTempoRate = () => .8;
  bridge.processAudio = async () => ({ ...preview("restored.wav"), tempoRate: .8 });
  await api.applyAudioPreview();
  assert.equal(master.currentTime, 12.5);
  assert.equal(state.unlinkedSourceTime, null);
});

test("full reanalysis keeps a user-edited song title",async()=>{
 const {api,state,master,errors}=previewSession();
 state.chart.title="Manual title";
 Object.assign(api.context,{
   elements:{audioPlayer:master,analysisModeInput:{value:"fast"}},
   window:{chordPilot:{analyze:async()=>({title:"source-file",bars:[{chord:"F"}],tempo:120})}},
   clearLog:noop,openEditorPanel:noop,appendLog:noop,addJob:noop,setAnalysisActive:noop,
   collectAnalysisOptions:()=>({}),preserveMelodyAnalysis:noop,renderMeta:noop,renderBars:noop,
   renderStems:noop,chartKeyText:()=>"F",finishJob:noop,renderHome:noop});
 await api.analyzeAudio();
 assert.deepEqual(errors,[]);assert.equal(state.chart.title,"Manual title");assert.equal(state.chart.bars[0].chord,"F");
});

for(const scenario of [
  {name:'primary mute',lane:'vocals',muted:true,failed:'drums',reject:true},
  {name:'custom primary gain',lane:'vocals',muted:false,gain:.25,failed:'drums',reject:true},
  {name:'active piano component',lane:'piano',muted:false,failed:'piano',reject:true},
  {name:'primary bass solo',lane:'bass',muted:false,solo:'bass',failed:'drums',reject:true},
  {name:'muted piano solo',lane:'piano',muted:true,solo:'piano',failed:'piano',reject:true},
  {name:'piano solo with a missing base',lane:'piano',muted:true,solo:'piano',failed:'drums',reject:true},
  {name:'complete primary solo',lane:'bass',muted:false,solo:'bass',failed:'horn',reject:false},
  {name:'optional solo-only with missing base',lane:'horn',muted:true,solo:'horn',failed:'drums',reject:true},
  {name:'optional solo with underlying base mute',lane:'vocals',muted:true,solo:'horn',failed:'drums',reject:true},
  {name:'optional solo-only lane',lane:'horn',muted:true,solo:'horn',failed:'horn',reject:true},
  {name:'unrestricted fallback',lane:'vocals',muted:false,failed:'drums',reject:false},
  {name:'all transformed lanes ready',lane:'vocals',muted:true,failed:null,reject:false}
])test('preview respects '+scenario.name+' when a stem encoder succeeds or fails',async()=>{
  const f=previewSession();f.open('song.wav');
  const row=name=>({name,...source(name+'.wav')});
  const base=['vocals','drums','bass','other'].map(row),extra=['piano','guitar','other_residual','horn'].map(row);
  f.state.chart.stems={ok:true,stems:base,extra_stems:extra};
  f.state.stemPlayers=[...base,...extra].map(stem=>({stem,volume:.8,muted:extra.includes(stem)}));
  const selected=f.state.stemPlayers.find(p=>p.stem.name===scenario.lane);
  selected.muted=scenario.muted;selected.volume=scenario.gain??.8;
  f.state.useStemMixPlayback=true;f.state.soloStem=scenario.solo??null;
  const status=[];
  const {missingRestrictedPreviewStem}=loadScript('src/renderer/stems.js',['missingRestrictedPreviewStem'],{state:f.state,window:{chordPilot:{}}});
  Object.assign(f.api.context,{missingRestrictedPreviewStem,setStatus:v=>status.push(v),appendLog(){}});
  f.bridge.processAudio=async({audioPath})=>{if(audioPath===scenario.failed+'.wav')throw Error('unavailable');return preview(audioPath)};
  await f.api.applyAudioPreview();
  assert.equal(f.master.src,scenario.reject?'song.wav':'preview-song.wav');
  assert.equal(f.state.audioPreview===null,scenario.reject);
  assert.equal(f.state.soloStem,scenario.solo??null);
  assert.equal(selected.muted,scenario.muted);assert.equal(selected.volume,scenario.gain??.8);
  if(scenario.reject)assert.match(status.at(-1),new RegExp('no matching '+scenario.failed+' stem'));
});

test('unavailable base stem rows in saved manifests do not block valid restricted previews', async () => {
  const f = previewSession(); f.open('song.wav');
  const base = [
    { name: 'vocals', ...source('vocals.wav') },
    { name: 'drums', path: 'drums.wav', exists: false },
    { name: 'bass', ...source('bass.wav') },
    { name: 'other', ...source('other.wav') }
  ];
  f.state.chart.stems = { ok: true, stems: base, extra_stems: [] };
  f.state.stemPlayers = base.filter(StemManifest.usable).map(stem => ({ stem, volume: .8, muted: stem.name === 'vocals' }));
  f.state.useStemMixPlayback = true;
  const { missingRestrictedPreviewStem } = loadScript('src/renderer/stems.js', ['missingRestrictedPreviewStem'], { state: f.state, window: { chordPilot: {} } });
  Object.assign(f.api.context, { missingRestrictedPreviewStem, setStatus() {}, appendLog() {} });
  f.bridge.processAudio = async ({ audioPath }) => preview(audioPath);
  await f.api.applyAudioPreview();
  assert.equal(f.master.src, 'preview-song.wav');
  assert.ok(f.state.audioPreview);
});

for (const partial of [true, false]) {
  test(`missing original solo prevents a preview from substituting other audio (partial: ${partial})`, async () => {
    const f = previewSession();
    f.open("song.wav");
    const drums = { name: "drums", ...source("drums.wav") };
    const stems = [{ name: "bass", path: "bass.wav", exists: false }];
    if (partial) stems.push(drums);
    f.state.chart.stems = { ok: true, stems };
    f.state.stemPlayers = partial ? [{ stem: drums, muted: false, volume: .8 }] : [];
    f.state.soloStem = "bass";
    f.state.stemMixMemory = { active: true, soloStem: "bass" };
    f.state.useStemMixPlayback = true;
    const { missingRestrictedPreviewStem } = loadScript("src/renderer/stems.js", ["missingRestrictedPreviewStem"], {
      state: f.state, window: { chordPilot: {} }
    });
    let status;
    Object.assign(f.api.context, { missingRestrictedPreviewStem, setStatus: value => status = value, appendLog() {} });
    f.bridge.processAudio = async ({ audioPath }) => preview(audioPath);
    await f.api.applyAudioPreview();
    assert.equal(f.master.src, "song.wav");
    assert.equal(f.state.audioPreview, null);
    assert.match(status, /no matching bass stem/);
  });
}

for (const solo of ["bass", "piano", "horn"]) {
  test(`re-applying preview recovers a refreshed ${solo} solo once matching stems are encoded`, async () => {
    const f = previewSession();
    f.open("song.wav");
    const row = (name, path = name + ".wav") => ({ name, ...source(path) });
    const base = ["vocals", "drums", "bass", "other"].map(name => row(name));
    const extra = [row("piano"), row("horn")];
    const initial = { ok: true, stems: base, extra_stems: extra };
    const replaced = {
      ok: true,
      stems: base.map(s => s.name === solo ? row(solo, "new-" + solo + ".wav") : s),
      extra_stems: extra.map(s => s.name === solo ? row(solo, "new-" + solo + ".wav") : s)
    };
    f.state.stemPlayers = [];
    const stemsApi = loadScript("src/renderer/stems.js", ["missingRestrictedPreviewStem", "createStemPlayers"], {
      state: f.state, elements: { audioPlayer: f.master }, appendLog: noop, window: { chordPilot: {} },
      Audio: class { constructor(url) { this.src = url; this.paused = true; } pause() { this.paused = true; } }
    });
    f.state.audioPreview = {
      ...preview("song.wav"),
      stems: { ok: true, stems: [...base, ...extra].map(transformed) }
    };
    stemsApi.createStemPlayers(initial);
    f.state.useStemMixPlayback = true;
    f.state.soloStem = solo;
    f.state.chart.stems = replaced;
    stemsApi.createStemPlayers(replaced);
    assert.equal(f.state.soloStem, solo);
    assert.equal(f.state.stemPlayers.find(p => p.stem.name === solo), undefined);
    const statuses = [];
    Object.assign(f.api.context, {
      missingRestrictedPreviewStem: stemsApi.missingRestrictedPreviewStem,
      renderStems: bundle => stemsApi.createStemPlayers(bundle),
      setStatus: value => statuses.push(value),
      appendLog: noop
    });
    // Still rejects when the refreshed solo or a required base stem fails to encode.
    f.bridge.processAudio = async ({ audioPath }) => {
      if (audioPath === "new-" + solo + ".wav") throw Error("unavailable");
      return preview(audioPath);
    };
    await f.api.applyAudioPreview();
    assert.match(statuses.at(-1), new RegExp(`no matching ${solo} stem`));
    assert.equal(f.state.soloStem, solo);
    if (solo === "horn") {
      f.bridge.processAudio = async ({ audioPath }) => {
        if (audioPath === "drums.wav") throw Error("unavailable");
        return preview(audioPath);
      };
      await f.api.applyAudioPreview();
      assert.match(statuses.at(-1), /no matching drums stem/);
    }
    // Succeeds and restores the refreshed solo once matching preview stems encode.
    f.bridge.processAudio = async ({ audioPath }) => preview(audioPath);
    await f.api.applyAudioPreview();
    assert.deepEqual(f.errors, []);
    assert.equal(f.state.soloStem, solo);
    const player = f.state.stemPlayers.find(p => p.stem.name === solo);
    assert.equal(player?.audio.src, `preview-new-${solo}.wav`);
  });
}

test("preview reset stops old clocks and loads the replacement before setting source time", () => {
  const f = previewSession(), order = [];
  f.state.audioPreview = {tempoRate: 1.5};
  Object.assign(f.master, {currentTime: 3, paused: false,
    load() { order.push("load"); this.currentTime = 0; },
    play() { order.push(this.currentTime); return Promise.resolve(); }});
  Object.assign(f.api.context, {pauseStems: () => order.push("pause lanes"),
    stopMetronome: () => order.push("stop clicks"),
    renderStems: () => assert.equal(f.master.paused, true)});
  f.api.resetAudioPreview();
  assert.deepEqual(order, ["pause lanes", "stop clicks", "load", 4.5]);
});

test("resetAudioPreview rebuilds stems and arms mute before resuming playback", () => {
  const f = previewSession();
  f.open("song.wav");
  f.state.audioPreview = preview("song.wav");
  f.master.src = f.state.audioPreview.url;
  f.master.paused = false;
  f.master.muted = false;
  const order = [];
  f.master.play = () => { order.push(`play:muted=${f.master.muted}`); return Promise.resolve(); };
  Object.assign(f.api.context, {
    renderStems: () => { f.master.muted = true; order.push("renderStems"); },
    applyPlaybackRate: () => order.push("applyPlaybackRate")
  });
  f.api.resetAudioPreview();
  assert.deepEqual(order, ["renderStems", "applyPlaybackRate", "play:muted=true"]);
});

for (const solo of ["bass", "piano", "horn"]) {
  test(`preview rejects a restored or stale-player ${solo} solo whose bundle row is unusable`, async () => {
    for (const fromMemoryOnly of [true, false]) {
      const f = previewSession();
      f.open("song.wav");
      const row = (name, exists = true) => exists ? { name, ...source(name + ".wav") } : { name, path: name + ".wav", exists: false };
      const base = ["vocals", "drums", "bass", "other"].map(name => row(name, name !== solo));
      const extra = ["piano", "horn"].map(name => row(name, name !== solo));
      f.state.chart.stems = { ok: true, stems: base, extra_stems: extra };
      if (fromMemoryOnly) {
        f.state.stemPlayers = [];
        f.state.soloStem = null;
        f.state.stemMixMemory = { active: true, soloStem: solo, players: new Map() };
      } else {
        f.state.stemPlayers = [...base, ...extra].map(stem => ({ stem, volume: .8, muted: false }));
        f.state.soloStem = solo;
        f.state.useStemMixPlayback = true;
      }
      let status;
      const { missingRestrictedPreviewStem } = loadScript("src/renderer/stems.js", ["missingRestrictedPreviewStem"], {
        state: f.state, window: { chordPilot: {} }
      });
      Object.assign(f.api.context, { missingRestrictedPreviewStem, setStatus: value => status = value, appendLog: noop });
      f.bridge.processAudio = async ({ audioPath }) => preview(audioPath);
      await f.api.applyAudioPreview();
      assert.equal(f.master.src, "song.wav", `fromMemoryOnly=${fromMemoryOnly} must not install preview`);
      assert.equal(f.state.audioPreview, null);
      assert.match(status, new RegExp(`no matching ${solo} stem`));
    }
  });
}

test("preview rejects a preserved solo when the stem bundle is omitted or unavailable", async () => {
  for (const stems of [undefined, { ok: false, error: "unavailable" }]) {
    const f = previewSession();
    f.open("song.wav");
    f.state.chart.stems = stems;
    f.state.stemPlayers = [];
    f.state.soloStem = "bass";
    f.state.useStemMixPlayback = true;
    let status;
    const { missingRestrictedPreviewStem } = loadScript("src/renderer/stems.js", ["missingRestrictedPreviewStem"], {
      state: f.state, window: { chordPilot: {} }
    });
    Object.assign(f.api.context, { missingRestrictedPreviewStem, setStatus: value => status = value, appendLog: noop });
    f.bridge.processAudio = async ({ audioPath }) => preview(audioPath);
    await f.api.applyAudioPreview();
    assert.equal(f.master.src, "song.wav");
    assert.equal(f.state.audioPreview, null);
    assert.match(status, /no matching bass stem/);
  }
});
test('omitted bundle with an active saved mute rejects a misleading full-mix preview',async()=>{
 const f=previewSession();f.open('song.wav');f.state.stemPlayers=[];f.state.useStemMixPlayback=true;
 f.state.stemMixMemory={active:true,players:new Map([['bass',{muted:true,volume:.8}]]),laneModes:new Map([['bass','base']])};
 f.bridge.processAudio=async({audioPath})=>preview(audioPath);
 let status;
 const {missingRestrictedPreviewStem}=loadScript('src/renderer/stems.js',['missingRestrictedPreviewStem'],{state:f.state,window:{chordPilot:{}}});
 Object.assign(f.api.context,{missingRestrictedPreviewStem,setStatus:v=>status=v,appendLog:noop});
 await f.api.applyAudioPreview();
 assert.equal(f.state.audioPreview,null);assert.equal(f.master.src,'song.wav');assert.match(status,/no matching bass stem/);
});

test('a preview for an older stem take cannot replace the current playable mix',async()=>{
 const f=previewSession();f.open('song.wav');
 f.state.chart.stems={ok:true,stems:[vocal('old-vocals.wav')]};
 let finish;f.bridge.processAudio=({audioPath})=>audioPath==='song.wav'?new Promise(resolve=>finish=resolve):Promise.resolve(preview(audioPath));
 const pending=f.api.applyAudioPreview();
 f.state.chart.stems.stems[0]=vocal('new-vocals.wav');finish(preview('song.wav'));await pending;
 assert.equal(f.state.audioPreview,null);assert.equal(f.master.src,'song.wav');assert.equal(f.state.audioPreviewBusy,false);
});
test('changed tempo or tuning during pending encode cannot install a mismatched preview',async()=>{
 const f=previewSession();f.open('song.wav');let rate=1,tuning=0,finish;
 Object.assign(f.api.context,{audioTempoRate:()=>rate,tuningSemitones:()=>tuning});
 f.bridge.processAudio=()=>new Promise(resolve=>finish=resolve);
 const pending=f.api.applyAudioPreview();rate=1.25;tuning=.2;finish(preview('song.wav'));await pending;
 assert.equal(f.state.audioPreview,null);assert.equal(f.master.src,'song.wav');assert.equal(f.state.audioPreviewBusy,false);
});
test('late playback failure after resetting audio cannot report over another project',async()=>{
 const f=previewSession();f.open('song.wav');f.master.paused=false;let reject;
 f.master.play=()=>new Promise((_,fail)=>reject=fail);
 const notices=[];f.api.context.setStatus=message=>notices.push(message);
 f.api.resetAudioPreview();f.open('new.wav');notices.push('New song loaded');
 reject(Error('old playback failed'));await Promise.resolve();await Promise.resolve();
 assert.equal(notices.at(-1),'New song loaded');
});
test('a failed or superseded master preview never launches unused stem encodes',async()=>{
 for(const fail of [true,false]){
  const f=previewSession();f.open('song.wav');f.state.chart.stems={ok:true,stems:[vocal('vocals.wav')]};
  let finish, reject;const calls=[];
  f.bridge.processAudio=({audioPath})=>{calls.push(audioPath);return audioPath==='song.wav'?new Promise((ok,bad)=>{finish=ok;reject=bad}):Promise.resolve(preview(audioPath));};
  const job=f.api.applyAudioPreview();
  if(fail)reject(Error('decode failed'));else {f.api.resetAudioPreview();finish(preview('song.wav'));}
  await job;
  assert.deepEqual(calls,['song.wav']);
  assert.equal(f.state.audioPreview,null);
 }
});
test('relink refuses a different fingerprint before installing audio or attaching old stems',async()=>{
 const f=previewSession();f.open('old.wav');f.state.audio.exists=false;
 f.state.chart.structure={analysis:{source_hash:'a'.repeat(64)}};
 f.state.unlinkedSourceTime=17.25;let relinks=0;
 f.bridge.chooseAudio=async()=>({...source('different.wav'),content_sha256:'b'.repeat(64)});
 f.bridge.relinkStudySources=()=>relinks++;
 const notices=[];f.api.context.setStatus=v=>notices.push(v);
 await f.api.applyAudioPreview();
 assert.equal(f.state.audio.path,'old.wav');assert.equal(f.state.unlinkedSourceTime,17.25);assert.equal(relinks,0);
 assert.match(notices.at(-1),/does not match/i);
});
test('server fingerprint rejection leaves the saved session and source cursor intact',async()=>{
 const f=previewSession();f.open('old.wav');f.state.audio.exists=false;f.state.sessionPath='saved-id';f.state.unlinkedSourceTime=9;
 f.state.chart.stems={ok:true,stems:[vocal('old-vocal.wav')]};
 f.bridge.chooseAudio=async()=>source('new.wav');
 f.bridge.relinkSavedStems=async()=>{throw Error('The chosen audio does not match the saved recording fingerprint.');};f.api.context.appendLog=noop;
 const notices=[];f.api.context.setStatus=v=>notices.push(v);
 await f.api.applyAudioPreview();
 assert.equal(f.state.audio.path,'old.wav');assert.equal(f.state.unlinkedSourceTime,9);assert.match(notices.at(-1),/could not.*relink/i);
});

test("preview verifies only the original mix fingerprint and offers relink on mismatch",async()=>{
 const {state,bridge,api}=previewSession();
 const hash="a".repeat(64);
 state.audio.content_sha256=hash;
 state.chart.stems={ok:true,stems:[{name:"bass",path:"bass.wav",url:"bass.wav"}]};
 const inputs=[];
 bridge.processAudio=async p=>{inputs.push(p);return preview(p.audioPath);};
 await api.applyAudioPreview();
 assert.equal(inputs[0].expectedSourceHash,hash);
 assert.equal(inputs[1].expectedSourceHash,undefined);
 let choices=0;
 bridge.processAudio=async()=>{throw Object.assign(Error("The original recording changed."),{code:"SOURCE_UNVERIFIED"});};
 bridge.chooseAudio=async()=>{choices++;return null;};
 await api.applyAudioPreview();
 assert.equal(choices,1);
});

test("failed fingerprint verification disables original playback and leaves the saved chart relinkable at the source time",async()=>{
 const {state,bridge,master,api}=previewSession();
 state.audio.content_sha256="a".repeat(64);state.audioPreview={tempoRate:.8};
 const chart=state.chart;
 master.currentTime=12.5;master.paused=false;master.pause=()=>{master.paused=true;};
 master.removeAttribute=name=>{assert.equal(name,"src");master.src="";master.currentTime=0;};
 master.load=()=>{};
 let paused=0,changed=0;
 api.context.pauseStems=()=>paused++;api.context.updateProjectIdentity=()=>changed++;
 bridge.processAudio=async()=>{throw Object.assign(Error("The original recording changed or is unavailable. Relink the original recording."),{code:"SOURCE_UNVERIFIED"});};
 bridge.chooseAudio=async()=>null;
 await api.applyAudioPreview();
 assert.equal(state.audio.exists,false);assert.equal(state.chart,chart);
 assert.equal(state.unlinkedSourceTime,10);assert.equal(state.audioPreview,null);
 assert.equal(master.paused,true);assert.equal(master.src,"");assert.equal(paused,1);assert.equal(changed,1);
});

test("invalidating transformed playback rebuilds original stem lanes when relink is cancelled",async()=>{
 const {state,bridge,master,api}=previewSession();
 state.chart.stems={ok:true,stems:[{name:"bass",path:"original-bass.wav",url:"original-bass.wav"}]};
 state.audioPreview={tempoRate:.8,stems:{ok:true,stems:[{name:"bass",path:"preview-bass.wav"}]}};
 let rebuilt=0;
 api.context.renderStems=bundle=>{assert.equal(state.audioPreview,null);assert.equal(bundle,state.chart.stems);rebuilt++;};
 bridge.processAudio=async()=>{throw Object.assign(Error("The original recording changed or is unavailable. Relink the original recording."),{code:"SOURCE_UNVERIFIED"});};
 bridge.chooseAudio=async()=>null;
 master.currentTime=12.5;
 await api.applyAudioPreview();
 assert.equal(rebuilt,1);assert.equal(state.unlinkedSourceTime,10);
});

test("a pending stem encode cannot restore a master invalidated by a different operation",async()=>{
 const {state,bridge,master,api}=previewSession();
 state.chart.stems={ok:true,stems:[{name:"bass",path:"bass.wav",url:"bass.wav"}]};
 let finish,started;
 const ready=new Promise(resolve=>started=resolve);
 bridge.processAudio=async p=>p.audioPath==="old.wav"?preview(p.audioPath):new Promise(resolve=>{finish=resolve;started();});
 const pending=api.applyAudioPreview();
 await ready;
 api.context.markOriginalSourceUnverified();
 assert.equal(state.audio.exists,false);assert.equal(master.src,"");
 finish(preview("bass.wav"));await pending;
 assert.equal(state.audioPreview,null);assert.equal(master.src,"");assert.equal(state.audioPreviewBusy,false);
});

test('a delayed Reset action cannot reconnect an invalidated original recording',async()=>{
 const {state,bridge,master,api}=previewSession();
 state.audio.content_sha256="a".repeat(64);
 state.audioPreview={tempoRate:.8};
 master.currentTime=12.5;
 bridge.processAudio=async()=>{throw Object.assign(Error("The original recording changed or is unavailable. Relink the original recording."),{code:"SOURCE_UNVERIFIED"});};
 bridge.chooseAudio=async()=>null;
 await api.applyAudioPreview();
 assert.equal(state.audio.exists,false);assert.equal(master.src,"");assert.equal(state.unlinkedSourceTime,10);
 api.resetAudioPreview();
 assert.equal(master.src,"");
 assert.equal(state.audio.url,"");
 assert.equal(state.unlinkedSourceTime,10);
});

test("transformed stem stores the original source receipt and its own media identity",async()=>{
 const old="a".repeat(64),next="b".repeat(64);
 const api=loadScript("src/renderer/actions.js",["processAudioPreviewBundle"],{window:{chordPilot:{async processAudio({audioPath}){return {id:"preview-"+audioPath,path:"preview-"+audioPath,url:"/p/"+audioPath,content_sha256:next};}}}});
 const result=await api.processAudioPreviewBundle("mix",[{name:"bass",id:"original-id",path:"original-path",content_sha256:old}],2,1);
 const row=result.stems.stems[0];
 assert.equal(row.id,"preview-original-path");
 assert.equal(row.source_content_sha256,old);assert.equal(row.content_sha256,next);
 assert.equal(row.source_path,"original-path");
});

test("reanalysis replacing a chart during preview cannot leave the new chart permanently busy",async()=>{
 const f=previewSession();f.open('song.wav');let finish;
 f.bridge.processAudio=()=>new Promise(resolve=>finish=resolve);
 Object.assign(f.api.context,{renderMeta:noop,renderBars:noop,renderHome:noop,updateButtons:noop});
 const old=f.api.applyAudioPreview();assert.equal(f.state.audioPreviewBusy,true);
 const newChart={key_offset:3,bars:[]};f.api.applyAnalyzedChart(newChart);
 assert.equal(f.state.audioPreviewBusy,false);
 finish(preview('song.wav'));await old;
 assert.equal(f.state.chart,newChart);assert.equal(f.master.src,'song.wav');assert.equal(f.state.audioPreviewBusy,false);
});

test("browser preview reset aborts its queued HTTP encode and exact retry is new",async()=>{
 const f=previewSession();f.open('song.wav');f.bridge.isWebRuntime=true;f.api.context.AbortController=AbortController;let oldSignal,runs=0;
 f.bridge.processAudio=(payload,options)=>{runs++;if(runs>1)return Promise.resolve(preview('song.wav'));oldSignal=options?.signal;return new Promise((_,reject)=>oldSignal?.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));};
 const old=f.api.applyAudioPreview();assert.ok(oldSignal&&!oldSignal.aborted);f.api.resetAudioPreview();assert.ok(oldSignal.aborted);await old;
 await f.api.applyAudioPreview();assert.equal(runs,2);assert.equal(f.master.src,'preview-song.wav');assert.equal(f.state.audioPreviewBusy,false);
});

test("stem preparation cancels pending preview only when take identity changed",async()=>{
 const f=previewSession();f.open('song.wav');f.bridge.isWebRuntime=true;f.api.context.AbortController=AbortController;let signal;
 const bundle={ok:true,stems:[{name:'bass',path:'bass.wav',url:'bass.wav',content_sha256:'a'.repeat(64)}]};f.state.chart.stems=bundle;
 f.bridge.processAudio=(payload,options)=>{signal=options.signal;return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('aborted')),{once:true}));};
 const job=f.api.applyAudioPreview();
 f.api.context.invalidatePreviewForStemReplacement(bundle,{...bundle,stems:[{...bundle.stems[0],duration:10}]});assert.equal(signal.aborted,false);
 f.api.context.invalidatePreviewForStemReplacement(bundle,{...bundle,stems:[{...bundle.stems[0],content_sha256:'b'.repeat(64)}]});assert.equal(signal.aborted,true);
 await job;assert.equal(f.state.audioPreviewBusy,false);assert.equal(f.master.src,'song.wav');
});

test("applyAnalyzedChart resets active audio preview back to original recording",()=>{
 const f=previewSession();f.open('song.wav');
 f.state.audioPreview={...preview('song.wav'),tempoRate:.5};
 f.master.src=f.state.audioPreview.url;
 f.master.currentTime=10;
 Object.assign(f.api.context,{renderMeta:noop,renderBars:noop,renderHome:noop,updateButtons:noop});
 f.api.applyAnalyzedChart({bars:[{chord:'C'}],tempo:120});
 assert.equal(f.state.audioPreview,null);
 assert.equal(f.master.src,'song.wav');
 assert.equal(f.master.currentTime,5);
});

test("relink restores matching full-mix lyrics staleness and refreshes UI views on preview relink and unverified source",async()=>{
 const digest='a'.repeat(64);
 const f=previewSession();f.open('old.wav');
 f.state.chart.lyrics={ok:true,source:'full mix',source_content_sha256:digest,stale:true,lines:[]};
 const refreshed=[];
 Object.assign(f.api.context,{
  renderMeta:()=>refreshed.push('meta'),renderBars:()=>refreshed.push('bars'),
  renderStems:()=>refreshed.push('stems'),renderStudy:()=>refreshed.push('study'),
  renderHome:()=>refreshed.push('home'),updateButtons:()=>refreshed.push('buttons')
 });
 f.bridge.chooseAudio=async()=>({...source('restored.wav'),content_sha256:digest});
 await f.api.applyAudioPreview();
 assert.equal(f.state.chart.lyrics.stale,false);
 for(const view of ['meta','bars','stems','study','home'])assert.ok(refreshed.includes(view),view);

 // Mismatched hash leaves full-mix lyrics stale
 const f2=previewSession();f2.open('old.wav');
 f2.state.chart.lyrics={ok:true,source:'full mix',source_content_sha256:digest,stale:true,lines:[]};
 f2.bridge.chooseAudio=async()=>({...source('other.wav'),content_sha256:'b'.repeat(64)});
 await f2.api.applyAudioPreview();
 assert.equal(f2.state.chart.lyrics.stale,true);
});
