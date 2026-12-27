const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript, plain } = require("./helpers/load-script");

const stem = (name, exists = true) => ({ name, path: name + ".wav", url: "file:///" + name + ".wav", exists });
function fixture(extra = []) {
  return {
    ok: true, stems: ["vocals", "bass", "drums", "other"].map(name => stem(name)),
    ...(extra.length ? { extra_stems: extra } : {})
  };
}
function renderer(overrides = {}) {
  const state = { stemPlayers: [], audioPreview: null };
  const elements = { audioPlayer: { muted: false, paused: true, currentTime: 8 } };
  const api = loadScript("src/renderer/stems.js",
    ["createStemPlayers", "renderStems", "ensureStemPlayersForTimeline", "clearStems", "restoreStemMixer", "stemMixerSettings", "syncStemTimes", "applyStemMix", "setStemVolume", "settleStemSeek", "pauseStems", "playStems"], {
      ...overrides,
      state, elements, window: {}, appendLog() {}, applyMasterVolume() {}, renderTimeline() {}, applyPlaybackRate() {},
      Audio: class FakeAudio {
        constructor(url) { this.src = url; this.paused = true; this.currentTime = 0; }
        pause() { this.paused = true; }
        play() { this.paused = false; return Promise.resolve(); }
      }
    });
  return { api, state, elements };
}
const get = (state, name) => state.stemPlayers.find(p => p.stem.name === name);
for (const [label, muted, volume, active, blocked] of [
  ["mute", true, .8, true, true],
  ["custom gain", false, .3, true, true],
  ["normal mix", false, .8, true, false],
  ["source mode", true, .8, false, false]
]) {
  test(`all stems missing keeps ${label} on restore and play`, async () => {
    const {api, state, elements} = renderer();
    Object.assign(state, {currentView: "song", editorPanel: "arrange"});
    const bundle = fixture();
    bundle.stems = bundle.stems.map(s => ({...s, exists: false, url: ""}));
    api.restoreStemMixer({version: 1, active, lanes: [{id: "vocals", muted, volume}]}, bundle);
    assert.equal(api.createStemPlayers(bundle), false);
    await api.applyStemMix();
    assert.equal(elements.audioPlayer.muted, blocked, "before play");
    elements.audioPlayer.paused = false;
    await api.playStems();
    assert.equal(elements.audioPlayer.muted, blocked, "during play");
    api.clearStems();
    assert.equal(elements.audioPlayer.muted, false);
  });
}
test("a backward seek resumes only the audible ended lane and clears temporary rate drift", async () => {
  const {api, state, elements} = renderer({setInterval: () => 1, clearInterval() {}});
  api.createStemPlayers(fixture());
  state.soloStem = "bass";
  Object.assign(elements.audioPlayer, {paused: false, currentTime: 2, playbackRate: .8});
  const bass = get(state, "bass").audio;
  Object.assign(bass, {currentTime: 4, duration: 4, ended: true, playbackRate: .84});
  api.settleStemSeek();
  assert.equal(bass.paused, false);
  assert.equal(bass.currentTime, 2);
  assert.equal(bass.playbackRate, .8);
  assert.equal(get(state, "other").audio.paused, true);
  bass.playbackRate = .77;
  api.settleStemSeek();
  assert.equal(bass.playbackRate, .8);
});

test("reapplying a solo beyond its duration cannot replay it from zero or expose the master", async () => {
  const {api, state, elements} = renderer();
  api.createStemPlayers(fixture());
  state.soloStem = "bass";
  elements.audioPlayer.paused = false;
  const bass = get(state, "bass").audio;
  Object.assign(bass, {currentTime: 4, duration: 4, ended: true});
  await api.applyStemMix();
  assert.equal(bass.paused, true);
  assert.equal(elements.audioPlayer.muted, true);
  elements.audioPlayer.currentTime = 1;
  api.settleStemSeek();
  assert.equal(bass.paused, false);
  api.clearStems();
});

test("rendering a live mixer starts each lane once at its saved gain", () => {
  const {api, state, elements} = renderer({setInterval: () => 1, clearInterval() {}});
  const starts = [];
  api.context.Audio.prototype.play = function () {
    starts.push(this.volume);
    this.paused = false;
    return Promise.resolve();
  };
  api.context.renderTimeline = options => {
    if (!options?.stemsReady) api.applyStemMix();
  };
  state.masterVolume = .5;
  elements.audioPlayer.paused = false;
  api.renderStems(fixture());
  assert.deepEqual(starts, [.4, .4, .4, .4]);
  api.clearStems();
});

test("timeline-only construction initializes both base and extra players before play", () => {
  const {api, state} = renderer();
  Object.assign(state, {masterVolume: .5, playbackRate: .75});
  api.ensureStemPlayersForTimeline(fixture([stem("piano")]));
  for (const p of state.stemPlayers) {
    assert.equal(p.audio.volume, .4);
    assert.equal(p.audio.playbackRate, .75);
  }
});

test("unavailable saved gain has a reset even in the consolidated analysis panel", async () => {
  const {api, state, elements} = renderer();
  Object.assign(state, {currentView: "song", editorPanel: "analysis"});
  const bundle = {ok: true, stems: [stem("bass", false)]};
  api.restoreStemMixer({version: 1, active: false, lanes: [{id: "bass", muted: false, volume: .4}]}, bundle);
  api.ensureStemPlayersForTimeline(bundle);
  assert.equal(elements.audioPlayer.muted, true);
  assert.deepEqual(plain(api.context.missingRestrictedMixLanes()), ["bass"]);
  assert.equal(api.context.clearMissingMixRestriction("bass"), true);
  assert.equal(elements.audioPlayer.muted, false);
});

test("redrawing an incomplete preview reports the same omission only once", () => {
  const {api, state} = renderer(), logs = [], bundle = fixture();
  api.context.appendLog = message => logs.push(message);
  state.audioPreview = {tempoRate: 1.25};
  api.ensureStemPlayersForTimeline(bundle);
  api.ensureStemPlayersForTimeline(bundle);
  assert.equal(logs.length, 1);
});

test("after master seek, recover a late decoder without disturbing paused or muted lanes", async () => {
  let tick;
  const {api, state, elements} = renderer({
    setInterval(fn) { tick = fn; return 1; },
    clearInterval() { tick = null; }
  });
  api.createStemPlayers(fixture());
  state.soloStem = "other";
  elements.audioPlayer.paused = false;
  await api.applyStemMix();
  const stem = get(state, "other").audio;
  stem.seeking = true;
  api.settleStemSeek();
  elements.audioPlayer.currentTime = 8.28;
  tick();
  assert.equal(stem.currentTime, 8);
  stem.seeking = false;
  tick();
  assert.equal(stem.currentTime, 8.28);
  assert.equal(get(state, "bass").audio.currentTime, 0);
  elements.audioPlayer.currentTime = 8.32;
  tick();
  assert.equal(stem.currentTime, 8.28);
  api.pauseStems();
  assert.equal(tick, null);
});
test("session settings round-trip independent volume, mute and solo on four/six/expanded lanes",()=>{
  for(const more of [[], [stem("piano"),stem("guitar"),stem("other_residual")], [stem("voice_lead"),stem("brass"),stem("strings"),stem("choir",false)]]){
    const session=fixture(more), before=renderer(), reopened=renderer();
    before.api.createStemPlayers(session);
    get(before.state,"vocals").volume=.47;
    get(before.state,"bass").muted=true;
    const solo=more[0]?.name||"drums";
    before.state.soloStem=solo;before.state.useStemMixPlayback=true;
    const json=JSON.parse(JSON.stringify(before.api.stemMixerSettings(session)));
    reopened.api.restoreStemMixer(json,session);
    reopened.api.createStemPlayers(session);
    assert.equal(get(reopened.state,"vocals").volume,.47);
    assert.equal(get(reopened.state,"bass").muted,true);
    assert.equal(reopened.state.soloStem,solo);
    assert.equal(reopened.state.useStemMixPlayback,true);
    assert.equal(get(reopened.state,"choir"),undefined);
    assert.deepEqual(plain(reopened.api.stemMixerSettings(session)),json);
  }
});
test("incomplete transformed mix falls back to source and remembers controls for the next rebuild",()=>{
  const session=fixture([stem("piano")]), {api,state}=renderer();
  api.createStemPlayers(session);
  state.soloStem="piano";state.useStemMixPlayback=true;
  get(state,"piano").volume=.26;
  state.audioPreview={stems:{ok:true,stems:[stem("bass")]}};
  assert.equal(api.createStemPlayers(session),false);
  assert.equal(state.stemPlayers.length,0);
  assert.equal(state.soloStem,null);
  assert.equal(plain(api.stemMixerSettings(session)).lanes.find(l=>l.id==="piano").volume,.26);
  state.audioPreview=null;
  assert.equal(api.createStemPlayers(session),true);
  assert.equal(state.soloStem,"piano");
  assert.equal(get(state,"piano").volume,.26);
});
test("paused stem mix arms its clock silently before native playback begins", async () => {
  const {api,state,elements}=renderer();
  state.currentView="song";
  state.editorPanel="analysis";
  api.createStemPlayers(fixture([stem("piano")]));
  state.soloStem="piano";
  await api.applyStemMix();
  assert.equal(elements.audioPlayer.muted,true);
  assert.ok(state.stemPlayers.every(p=>p.audio.paused));

  state.editorPanel="arrange";
  state.useStemMixPlayback=false;
  await api.applyStemMix();
  assert.equal(elements.audioPlayer.muted,false);
  assert.ok(state.stemPlayers.every(p=>p.audio.paused));

  await api.setStemVolume(get(state,"piano"),.37);
  assert.equal(elements.audioPlayer.muted,true);
  assert.ok(state.stemPlayers.every(p=>p.audio.paused));

  api.clearStems();
  assert.equal(elements.audioPlayer.muted,false);
});

test("transformed playback uses only transformed audio; missing optional solo does not mute source",async()=>{
  const session=fixture([stem("piano")]), {api,state,elements}=renderer();
  api.restoreStemMixer({version:1,active:true,solo:"piano",lanes:[{id:"piano",volume:0.4,muted:false}]},session);
  state.audioPreview={stems:{ok:true,stems:session.stems.map(s=>({...s,path:"shifted-"+s.path,url:"shifted-"+s.url}))}};
  assert.equal(api.createStemPlayers(session),true);
  assert.equal(get(state,"piano"),undefined);
  assert.equal(state.soloStem,null);
  assert.ok(state.stemPlayers.every(p=>p.audio.src.startsWith("shifted-")));
  api.syncStemTimes({isSeek:true});assert.ok(state.stemPlayers.every(p=>p.audio.currentTime===8));
  elements.audioPlayer.paused=false;
  assert.equal(await api.applyStemMix(),true);
  api.clearStems();
  assert.equal(elements.audioPlayer.muted,false);
  assert.equal(api.stemMixerSettings(session).solo,null);
});

test("solo-only lane restores its gain and solo but never saves an ineffective legacy mute", () => {
  const session = fixture([stem("piano"), stem("horn")]);
  for (const legacyMuted of [true, false, undefined]) {
    const {api,state} = renderer();
    api.restoreStemMixer({version:1,active:true,solo:"horn",lanes:[
      {id:"horn",volume:.37,muted:legacyMuted}, {id:"piano",volume:.52,muted:true},
      {id:"other",volume:.61,muted:false}
    ]},session);
    api.createStemPlayers(session);
    const saved = plain(api.stemMixerSettings(session));
    assert.equal(state.soloStem,"horn");
    assert.deepEqual(saved.lanes.find(l=>l.id==="horn"),{id:"horn",volume:.37});
    assert.deepEqual(saved.lanes.find(l=>l.id==="piano"),{id:"piano",muted:true,volume:.52});
    assert.deepEqual(saved.lanes.find(l=>l.id==="other"),{id:"other",muted:false,volume:.61});
  }
});
test("a preview without optional solo media never plays its original but can restore its audition", () => {
  const session=fixture([stem("horn")]), {api,state}=renderer();
  api.createStemPlayers(session); state.soloStem="horn"; state.useStemMixPlayback=true;
  state.audioPreview={stems:{ok:true,stems:session.stems.map(s=>({...s,url:"shifted-"+s.url}))}};
  api.createStemPlayers(session);
  assert.equal(state.soloStem,null);
  assert.equal(get(state,"horn"),undefined);
  assert.equal(api.stemMixerSettings(session).solo,"horn","saved original audition survives temporary missing media");
  state.audioPreview=null; api.createStemPlayers(session);
  assert.equal(state.soloStem,"horn");
});

test("starting a solo from pause catches up a late decoder without a new master seek", async () => {
  let tick;
  const { api, state, elements } = renderer({
    setInterval(fn) { tick = fn; return 1; },
    clearInterval() { tick = null; }
  });
  api.createStemPlayers(fixture());
  state.soloStem = "vocals";
  elements.audioPlayer.paused = false;
  await api.applyStemMix();
  const voice = get(state, "vocals").audio;
  assert.equal(voice.currentTime, 8);
  elements.audioPlayer.currentTime = 8.37;
  assert.equal(typeof tick, "function");
  tick();
  assert.equal(voice.currentTime, 8.37);
  assert.equal(get(state, "bass").audio.currentTime, 0);
  api.clearStems();
  assert.equal(tick, null);
});

test("solo auditions a muted primary lane without losing its mix mute on exit or reopen", async () => {
  const session = fixture([stem("piano")]);
  const {api,state,elements} = renderer();
  api.createStemPlayers(session);
  const bass = get(state,"bass");
  bass.muted = true;
  state.useStemMixPlayback = true;
  state.soloStem = "bass";
  elements.audioPlayer.paused = false;
  assert.equal(await api.applyStemMix(), true, "solo must audition muted bass");
  assert.equal(bass.audio.muted, false);
  assert.ok(state.stemPlayers.filter(p=>p!==bass).every(p=>p.audio.muted && p.audio.paused));
  assert.equal(elements.audioPlayer.muted,true);
  assert.equal(bass.muted,true,"solo must not overwrite the mix mute");
  const saved=plain(api.stemMixerSettings(session));
  const reopened=renderer();
  reopened.api.restoreStemMixer(saved,session);
  reopened.api.createStemPlayers(session);
  reopened.elements.audioPlayer.paused=false;
  assert.equal(await reopened.api.applyStemMix(),true);
  assert.equal(get(reopened.state,"bass").audio.muted,false);
  reopened.state.soloStem=null;
  await reopened.api.applyStemMix();
  assert.equal(get(reopened.state,"bass").audio.muted,true,"the old mix mute must return");
  assert.equal(get(reopened.state,"drums").audio.muted,false);
  api.clearStems();
  reopened.api.clearStems();
});

test("changing another lane's mute during playback does not hard seek the already audible solo", async () => {
  const {api,state,elements} = renderer();
  api.createStemPlayers(fixture());
  state.soloStem="bass";
  elements.audioPlayer.paused=false;
  await api.applyStemMix();
  const audio = get(state,"bass").audio;
  // A healthy playing decoder naturally trails the master slightly.
  elements.audioPlayer.currentTime=8.08;
  audio.currentTime=8.04;
  get(state,"drums").muted=true;
  await api.applyStemMix();
  assert.equal(audio.currentTime,8.04,"a routine mixer toggle must not seek the playing bass");
  assert.ok(audio.playbackRate>1,"small clock drift should be corrected gradually");
  assert.equal(elements.audioPlayer.muted,true);
  api.clearStems();
});

test("failed playback of the remaining unmuted lane never leaks the full mix", async () => {
  const {api,state,elements}=renderer();
  api.createStemPlayers(fixture());
  for(const p of state.stemPlayers) p.muted=p.stem.name!=="bass";
  const bass=get(state,"bass");
  bass.audio.play=()=>Promise.reject(new Error("decoder unavailable"));
  elements.audioPlayer.paused=false;
  await api.applyStemMix();
  assert.equal(elements.audioPlayer.muted,true,"full mix would audibly restore three explicitly muted instruments");
  assert.ok(state.stemPlayers.filter(p=>p!==bass).every(p=>p.audio.muted && p.audio.paused));
  api.clearStems();
});

test("an unreadable solo stays silent until explicitly deselected, then restores the allowed mix", async () => {
  const {api,state,elements}=renderer();
  api.createStemPlayers(fixture([stem("piano")]));
  get(state,"vocals").muted=true;get(state,"other").muted=true;
  const piano=get(state,"piano");
  piano.audio.error={code:4};
  piano.audio.play=()=>Promise.reject(new Error("decoder unavailable"));
  state.soloStem="piano";
  elements.audioPlayer.paused=false;
  await api.applyStemMix();
  assert.equal(state.soloStem,"piano");
  assert.equal(elements.audioPlayer.muted,true);
  assert.ok(state.stemPlayers.filter(p=>p!==piano).every(p=>p.audio.muted&&p.audio.paused));
  state.soloStem=null;
  await api.applyStemMix();
  assert.equal(elements.audioPlayer.muted,true);
  assert.equal(get(state,"bass").audio.paused,false);
  assert.equal(get(state,"drums").audio.paused,false);
  assert.equal(get(state,"vocals").audio.muted,true);
  assert.equal(get(state,"other").audio.muted,true);
  api.clearStems();
});

test("a transient rejected solo retains selection without playing an unsoloed source", async () => {
  const {api,state,elements}=renderer();
  api.createStemPlayers(fixture());
  state.soloStem="bass";
  get(state,"bass").audio.play=()=>Promise.reject(new Error("temporarily unavailable"));
  elements.audioPlayer.paused=false;
  await api.applyStemMix();
  assert.equal(state.soloStem,"bass");
  assert.equal(elements.audioPlayer.muted,true);
  api.clearStems();
});

test("fallback never discards an explicit per-lane gain setting", async () => {
  const {api,state,elements}=renderer();
  api.createStemPlayers(fixture());
  get(state,"vocals").volume=.15;
  for(const p of state.stemPlayers) p.audio.play=()=>Promise.reject(new Error("decoder unavailable"));
  elements.audioPlayer.paused=false;
  await api.applyStemMix();
  assert.equal(elements.audioPlayer.muted,true,"the full recording cannot respect reduced vocal gain");
  api.clearStems();
});

test("a reopened partial mix cannot leak an explicitly muted missing base lane",async()=>{
 const {api,state,elements}=renderer();
 const complete=fixture();const partial={...complete,stems:complete.stems.map(s=>s.name==="vocals"?{...s,url:"",exists:false,status:"missing"}:s)};
 api.restoreStemMixer({version:1,active:true,solo:null,lanes:[{id:"vocals",volume:.8,muted:true}]},partial);
 api.createStemPlayers(partial);
 assert.equal(get(state,"vocals"),undefined);
 assert.equal(state.stemPlayers.length,3);
 for(const p of state.stemPlayers)p.audio.play=()=>Promise.reject(new Error("decoder unavailable"));
 elements.audioPlayer.paused=false;
 await api.applyStemMix();
 assert.equal(elements.audioPlayer.muted,true,"the original recording would restore the deliberately muted vocal");
 api.clearStems();
});

test("a missing base lane with explicit gain cannot silently fall back to the original mix",async()=>{
 const {api,state,elements}=renderer();
 const complete=fixture();const partial={...complete,stems:complete.stems.map(s=>s.name==="vocals"?{...s,url:"",exists:false,status:"missing"}:s)};
 api.restoreStemMixer({version:1,active:true,solo:null,lanes:[{id:"vocals",volume:.3,muted:false}]},partial);
 api.createStemPlayers(partial);
 for(const p of state.stemPlayers)p.audio.play=()=>Promise.reject(new Error("decoder unavailable"));
 elements.audioPlayer.paused=false;
 await api.applyStemMix();
 assert.equal(elements.audioPlayer.muted,true);
 api.clearStems();
});

test("a missing lane with ordinary gain and no mute still permits the unrestricted fallback",async()=>{
 const {api,state,elements}=renderer();
 const bundle=fixture();bundle.stems=bundle.stems.map(s=>s.name==="vocals"?{...s,url:"",exists:false,status:"missing"}:s);
 api.restoreStemMixer({version:1,active:true,solo:null,lanes:[{id:"vocals",volume:.8,muted:false}]},bundle);
 api.createStemPlayers(bundle);
 for(const p of state.stemPlayers)p.audio.play=()=>Promise.reject(new Error("decoder unavailable"));
 elements.audioPlayer.paused=false;
 await api.applyStemMix();
 assert.equal(elements.audioPlayer.muted,false);
 api.clearStems();
});

for (const total of [false, true]) {
  test(`saved missing solo keeps other sources silent (all lanes missing: ${total})`, async () => {
    const {api,state,elements}=renderer();
    const complete=fixture();
    const bundle={...complete, stems:complete.stems.map(s=>total||s.name==="bass"?{...s,exists:false,url:"",status:"missing"}:s)};
    api.restoreStemMixer({version:1,active:true,solo:"bass",lanes:[]},bundle);
    api.createStemPlayers(bundle);
    await api.applyStemMix();
    assert.equal(elements.audioPlayer.muted,true,"master must be armed silently before playback");
    elements.audioPlayer.paused=false;
    await api.playStems();
    assert.equal(elements.audioPlayer.muted,true,"master must not replace missing solo");
    assert.ok(state.stemPlayers.every(p=>p.audio.muted && p.audio.paused),"unsoloed lanes must not play");
    assert.equal(api.stemMixerSettings(bundle).solo,"bass","retain the selected missing lane through save");
    api.createStemPlayers(complete);
    await api.applyStemMix();
    assert.equal(state.soloStem,"bass");
    assert.equal(get(state,"bass").audio.paused,false,"restored lane resumes audition");
    assert.ok(state.stemPlayers.filter(p=>p.stem.name!=="bass").every(p=>p.audio.muted && p.audio.paused));
    api.clearStems();
  });
}

for (const [label, solo, lanes] of [
  ["solo", "bass", []],
  ["mute", null, [{id:"bass",muted:true,volume:.8}]],
  ["gain", null, [{id:"bass",muted:false,volume:.2}]]
]) {
  test(`timeline rebuild with all lanes missing does not unarm saved ${label}`, async () => {
    const {api,elements}=renderer();
    const bundle=fixture();
    bundle.stems=bundle.stems.map(s=>({...s,exists:false,url:""}));
    api.restoreStemMixer({version:1,active:true,solo,lanes},bundle);
    api.createStemPlayers(bundle);
    await api.applyStemMix();
    assert.equal(elements.audioPlayer.muted,true);
    api.ensureStemPlayersForTimeline(bundle);
    assert.equal(elements.audioPlayer.muted,true,"timeline's zero-player rebuild must not unmute master");
  });
}

test("rebuilding a running restricted mix never transiently unmutes its clock", async () => {
  const { api, elements } = renderer();
  const bundle = { ok: true, stems: [stem("bass", false)] };
  api.restoreStemMixer({ version: 1, active: true, solo: "bass" }, bundle);
  api.ensureStemPlayersForTimeline(bundle);
  elements.audioPlayer.paused = false;
  await api.playStems();
  const writes = [];
  Object.defineProperty(elements.audioPlayer, "muted", {
    get: () => writes.at(-1) ?? true, set: value => writes.push(value)
  });
  api.ensureStemPlayersForTimeline(bundle);
  assert.ok(!writes.includes(false), "a rebuild must never request unmuted audio");
  api.clearStems();
  assert.equal(elements.audioPlayer.muted, false, "a real teardown still resets the master");
});

test("a refreshed base take cannot turn an active transformed primary solo into full-mix playback",async()=>{
  const {api,state,elements}=renderer();
  const original=fixture();
  const transformed=s=>({...s,path:"shifted-"+s.path,url:"shifted-"+s.url,source_path:s.path});
  state.audioPreview={stems:{ok:true,stems:original.stems.map(transformed)}};
  api.createStemPlayers(original);
  state.useStemMixPlayback=true;state.soloStem="bass";
  elements.audioPlayer.paused=false;
  await api.applyStemMix();
  assert.equal(get(state,"bass").audio.paused,false);
  const replaced={...original,stems:original.stems.map(s=>s.name==="bass"?{...s,path:"new-bass.wav",url:"file:///new-bass.wav"}:s)};
  assert.equal(api.createStemPlayers(replaced),false);
  await api.applyStemMix();
  assert.equal(state.soloStem,"bass","a stale transformed path cannot erase the requested solo");
  assert.equal(elements.audioPlayer.muted,true,"the transformed master cannot honor a solo");
  assert.equal(api.stemMixerSettings(replaced).solo,"bass");
  state.audioPreview=null;
  assert.equal(api.createStemPlayers(replaced),true);
  assert.equal(await api.applyStemMix(),true);
  assert.equal(get(state,"bass").audio.src,"file:///new-bass.wav");
  assert.ok(state.stemPlayers.filter(p=>p.stem.name!=="bass").every(p=>p.audio.paused));
  api.clearStems();
});

test("a refreshed component take cannot replace an active transformed component solo with other lanes",async()=>{
  const {api,state,elements}=renderer();
  const original=fixture([stem("piano")]);
  const transformed=s=>({...s,path:"shifted-"+s.path,url:"shifted-"+s.url,source_path:s.path});
  state.audioPreview={stems:{ok:true,stems:[...original.stems,...original.extra_stems].map(transformed)}};
  api.createStemPlayers(original);
  state.useStemMixPlayback=true;state.soloStem="piano";
  elements.audioPlayer.paused=false;
  await api.applyStemMix();
  assert.equal(get(state,"piano").audio.paused,false);
  const replaced={...original,extra_stems:[{...stem("piano"),path:"new-piano.wav",url:"file:///new-piano.wav"}]};
  api.createStemPlayers(replaced);
  await api.applyStemMix();
  assert.equal(state.soloStem,"piano");assert.equal(elements.audioPlayer.muted,true);
  assert.ok(state.stemPlayers.every(p=>p.audio.paused),"only the selected component is authorized");
  state.audioPreview=null;api.createStemPlayers(replaced);await api.applyStemMix();
  assert.equal(get(state,"piano").audio.src,"file:///new-piano.wav");
  assert.equal(get(state,"piano").audio.paused,false);
  api.clearStems();
});

test("a selected decoder-failed solo must not output the full recording or lose the selection", async () => {
  const {api,state,elements}=renderer();
  const bundle=fixture([stem("piano")]);
  api.restoreStemMixer({version:1,active:true,solo:"piano",lanes:[]},bundle);
  api.createStemPlayers(bundle);
  const piano=get(state,"piano");
  piano.audio.error={code:4};
  piano.audio.play=()=>Promise.reject(new Error("invalid audio data"));
  elements.audioPlayer.paused=false;
  await api.applyStemMix();
  assert.equal(elements.audioPlayer.muted,true,"full mix would defeat the requested solo");
  assert.equal(state.soloStem,"piano","decoder failure cannot cancel the user's requested solo");
  assert.ok(state.stemPlayers.filter(p=>p!==piano).every(p=>p.audio.muted&&p.audio.paused));
  assert.equal(api.stemMixerSettings(bundle).solo,"piano");
  api.clearStems();
});

test("refresh removing an entire selected lane stays silent, survives save/reopen, and can be cleared", async () => {
  const {api,state,elements}=renderer();
  const before=fixture([stem("horn")]), refreshed=fixture();
  api.createStemPlayers(before);state.soloStem="horn";state.useStemMixPlayback=true;
  elements.audioPlayer.paused=false;await api.applyStemMix();
  assert.equal(get(state,"horn").audio.paused,false);
  api.createStemPlayers(refreshed);await api.applyStemMix();
  assert.equal(state.soloStem,"horn");
  assert.equal(elements.audioPlayer.muted,true);
  assert.ok(state.stemPlayers.every(p=>p.audio.muted&&p.audio.paused));
  const settings=plain(api.stemMixerSettings(refreshed));
  assert.equal(settings.solo,"horn");
  const restored=renderer();
  restored.api.restoreStemMixer(settings,refreshed);
  restored.api.createStemPlayers(refreshed);
  restored.elements.audioPlayer.paused=false;await restored.api.applyStemMix();
  assert.equal(restored.state.soloStem,"horn");
  assert.ok(restored.state.stemPlayers.every(p=>p.audio.muted&&p.audio.paused));
  restored.state.soloStem=null;await restored.api.applyStemMix();
  assert.ok(restored.state.stemPlayers.some(p=>!p.audio.paused));
  api.clearStems();restored.api.clearStems();
});

test("same-song refresh without a stem bundle preserves explicit solo silence", async () => {
  const {api,state,elements}=renderer();
  api.createStemPlayers(fixture());state.soloStem="bass";state.useStemMixPlayback=true;
  elements.audioPlayer.paused=false;await api.applyStemMix();
  api.renderStems(undefined);
  assert.equal(state.soloStem,"bass");
  assert.equal(elements.audioPlayer.muted,true);
  assert.equal(state.stemPlayers.length,0);
  const saved=plain(api.stemMixerSettings(undefined));
  assert.equal(saved.solo,"bass");
  const restored=renderer();
  restored.api.restoreStemMixer(saved,undefined);
  restored.api.renderStems(undefined);
  assert.equal(restored.state.soloStem,"bass");
  assert.equal(restored.elements.audioPlayer.muted,true);
  restored.api.clearStems();api.clearStems();
});
for(const [label,muted,volume] of [['mute',true,.8],['custom gain',false,.3]]){
 test('omitted bundle preserves active '+label+' through reload without master leakage',async()=>{
  const f=renderer();f.api.createStemPlayers(fixture());
  const player=get(f.state,'bass');player.muted=muted;player.volume=volume;f.state.useStemMixPlayback=true;
  f.elements.audioPlayer.paused=false;await f.api.applyStemMix();
  f.api.renderStems(undefined);
  assert.equal(f.elements.audioPlayer.muted,true);
  assert.equal(f.state.stemPlayers.length,0);
  const saved=plain(f.api.stemMixerSettings(undefined));
  assert.equal(saved.active,true);assert.equal(saved.lanes.find(l=>l.id==='bass').mode,'base');
  const restored=renderer();restored.api.restoreStemMixer(saved,undefined);restored.api.renderStems(undefined);
  assert.equal(restored.elements.audioPlayer.muted,true);
  restored.elements.audioPlayer.paused=false;await restored.api.applyStemMix();
  assert.equal(restored.elements.audioPlayer.muted,true);
  restored.api.context.clearMissingMixRestriction('bass');await restored.api.applyStemMix();
  assert.equal(restored.elements.audioPlayer.muted,false);
 });
}

test('mixer controls expose updated solo and mute state to assistive technology',async()=>{
 const {api,state}=renderer();
 api.createStemPlayers(fixture());
 const player=get(state,'bass');
 const button=()=>({classList:{toggle(){}},setAttribute(k,v){this[k]=v;}});
 player.soloBtn=button();player.muteBtn=button();
 state.soloStem='bass';player.muted=true;
 await api.applyStemMix();
 assert.equal(player.soloBtn['aria-pressed'],'true');assert.equal(player.muteBtn['aria-pressed'],'true');
 state.soloStem=null;player.muted=false;await api.applyStemMix();
 assert.equal(player.soloBtn['aria-pressed'],'false');assert.equal(player.muteBtn['aria-pressed'],'false');
});

for(const [component,parent,extra] of [["vocals_lead","vocals",["vocals_lead","vocals_backing"]],["piano","other",["piano","guitar"]]]){
 test("missing active "+component+" component does not reintroduce its combined parent after rebuild/reopen",async()=>{
  const f=renderer();
  const bundle=fixture(extra.map(name=>stem(name)));
  if(parent==="vocals")bundle.manifest={version:1,lanes:extra.map(id=>({id,mode:"component",parent}))};
  f.api.createStemPlayers(bundle);
  f.state.useStemMixPlayback=true;get(f.state,component).muted=false;
  f.elements.audioPlayer.paused=false;await f.api.applyStemMix();
  assert.equal(get(f.state,parent).audio.paused,true);
  assert.equal(get(f.state,component).audio.paused,false);
  const omitted=fixture();
  f.api.renderStems(omitted);await f.api.applyStemMix();
  assert.equal(get(f.state,parent).audio.paused,true);
  assert.equal(get(f.state,"bass").audio.paused,false);
  assert.equal(f.elements.audioPlayer.muted,true);
  const parentTime=get(f.state,parent).audio.currentTime;
  f.elements.audioPlayer.currentTime=16;f.api.syncStemTimes({isSeek:true});
  assert.equal(get(f.state,parent).audio.currentTime,parentTime);
  assert.equal(get(f.state,"bass").audio.currentTime,16);
  const saved=plain(f.api.stemMixerSettings(omitted));
  const restored=renderer();restored.api.restoreStemMixer(saved,omitted);restored.api.renderStems(omitted);
  restored.elements.audioPlayer.paused=false;await restored.api.applyStemMix();
  assert.equal(get(restored.state,parent).audio.paused,true);
  assert.equal(get(restored.state,"bass").audio.paused,false);
  restored.api.context.clearMissingMixRestriction(component);await restored.api.applyStemMix();
  assert.equal(get(restored.state,parent).audio.paused,false);
  f.api.clearStems();restored.api.clearStems();
 });
}

test("legacy version-one missing component restrictions recover the known parent, or stay silent when parent is unknown",async()=>{
 for(const [id,parent] of [["piano","other"],["guitar","other"],["vocals_lead","vocals"],["custom",null]]){
  const f=renderer(),bundle=fixture();
  f.api.restoreStemMixer({version:1,active:true,solo:null,lanes:[{id,mode:"component",muted:false,volume:.8}]},bundle);
  f.api.renderStems(bundle);
  f.elements.audioPlayer.paused=false;await f.api.applyStemMix();
  if(parent){assert.equal(get(f.state,parent).audio.paused,true);assert.equal(get(f.state,"bass").audio.paused,false);}
  else assert.ok(f.state.stemPlayers.every(player=>player.audio.paused));
  assert.equal(f.elements.audioPlayer.muted,true);
  f.api.context.clearMissingMixRestriction(id);await f.api.applyStemMix();
  assert.equal(get(f.state,parent||"bass").audio.paused,false);
  f.api.clearStems();
 }
});

test("a same-path component replacement retires the old transformed solo by source receipt",async()=>{
 const {api,state,elements}=renderer(),oldHash="a".repeat(64),newHash="b".repeat(64),previewHash="c".repeat(64);
 const original=fixture();
 original.stems=original.stems.map(s=>({...s,content_sha256:oldHash}));
 state.audioPreview={stems:{ok:true,stems:original.stems.map(s=>({...s,path:"shifted-"+s.path,url:"shifted-"+s.url,source_path:s.path,source_content_sha256:oldHash,content_sha256:previewHash}))}};
 api.createStemPlayers(original);state.useStemMixPlayback=true;state.soloStem="bass";elements.audioPlayer.paused=false;
 await api.applyStemMix();assert.equal(get(state,"bass").audio.paused,false);
 const replacement={...original,stems:original.stems.map(s=>s.name==="bass"?{...s,content_sha256:newHash}:s)};
 assert.equal(api.createStemPlayers(replacement),false);
 await api.applyStemMix();
 assert.equal(state.soloStem,"bass");assert.equal(elements.audioPlayer.muted,true);
 assert.ok(state.stemPlayers.every(p=>p.audio.paused||p.audio.muted));
 state.audioPreview=null;api.createStemPlayers(replacement);await api.applyStemMix();
 assert.equal(get(state,"bass").stem.content_sha256,newHash);
 api.clearStems();
});

test("a waiting master parks every stem, including mixer changes, and preserves solo on resume",async()=>{
  const {api,state,elements}=renderer({setInterval:()=>1,clearInterval(){}});
  api.createStemPlayers(fixture());
  state.soloStem="bass";
  Object.assign(elements.audioPlayer,{paused:false,readyState:2,currentTime:1.25,playbackRate:1});
  await api.playStems();
  assert.equal(get(state,"bass").audio.paused,true,"play before the master can advance must not start the bass");
  assert.equal(elements.audioPlayer.muted,true);
  elements.audioPlayer.readyState=4;await api.playStems();
  assert.equal(get(state,"bass").audio.paused,false);
  elements.audioPlayer.readyState=2;api.pauseStems();
  state.soloStem="drums";await api.applyStemMix();
  assert.ok(state.stemPlayers.every(p=>p.audio.paused),"a mixer interaction must not escape buffering hold");
  assert.equal(elements.audioPlayer.muted,true);
  elements.audioPlayer.readyState=4;elements.audioPlayer.currentTime=2;await api.playStems();
  assert.equal(get(state,"drums").audio.currentTime,2);
  assert.equal(get(state,"drums").audio.paused,false);
  assert.equal(get(state,"bass").audio.paused,true);
  assert.equal(state.soloStem,"drums");
  assert.equal(elements.audioPlayer.muted,true);
});

test("late failed stem start cannot relax master mute while the recording is buffering",async()=>{
  const {api,state,elements}=renderer({setInterval:()=>1,clearInterval(){}});
  api.createStemPlayers(fixture());
  Object.assign(elements.audioPlayer,{paused:false,readyState:4,currentTime:1.25});
  let reject;
  const pending=new Promise((_,r)=>reject=r);
  for(const p of state.stemPlayers)p.audio.play=()=>pending;
  const starting=api.playStems();
  elements.audioPlayer.readyState=2;api.pauseStems();
  reject(new Error("play interrupted"));await starting;
  assert.ok(state.stemPlayers.every(p=>p.audio.paused));
  assert.equal(elements.audioPlayer.muted,true,"old async failure must not unmute the source");
});

test("mixer interactions cannot restart stems during a ready decoder's pending native seek", async()=>{
  const {api,state,elements}=renderer({setInterval:()=>1,clearInterval(){}});
  api.createStemPlayers(fixture());
  Object.assign(elements.audioPlayer,{paused:false,readyState:4,currentTime:1.25,seeking:true});
  state.soloStem="drums";await api.applyStemMix();
  assert.ok(state.stemPlayers.every(p=>p.audio.paused),"seeking must park even a decoder with readyState=4");
  assert.equal(elements.audioPlayer.muted,true);
  elements.audioPlayer.seeking=false;await api.playStems();
  assert.equal(get(state,"drums").audio.paused,false);
  assert.ok(state.stemPlayers.filter(p=>p.stem.name!=="drums").every(p=>p.audio.paused));
});
