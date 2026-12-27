const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript, plain } = require("./helpers/load-script");

function setup({ deferred = false, perLane = false } = {}) {
  const players = []; const messages = []; let frame; let finish;
  let sources = { other: { url: "original-other" }, full_mix: { url: "original-mix" } };
  class FakeAudio {
    constructor(url) { this.src = url; this.paused = true; this.currentTime = 0; this.duration = 10; this.events = {}; players.push(this); }
    addEventListener(name, callback) { this.events[name] = callback; }
    play() { this.paused = false; if(perLane && !this.warmed){return new Promise(resolve=>{this.ready=()=>{this.warmed=true;resolve();};});} return deferred ? new Promise((resolve) => { finish = () => { this.paused = false; resolve(); }; }) : Promise.resolve(); }
    pause() { this.paused = true; }
  }
  const state = { study: { draft: { start: 2.25, end: 3, sources: ["other"] } }, masterVolume: .4, playbackRate: .75, soloStem: "vocals", stemPlayers: [{ muted: true, volume: .9 }], audioPreview: { url: "transposed" } };
  const before = plain({ solo: state.soloStem, stems: state.stemPlayers });
  const loaded = loadScript("src/renderer/study-playback.js", ["playStudySelection", "stopStudyPlayback", "applyStudyPlaybackSettings", "isStudyPlaying"], {
    state, Audio: FakeAudio, StemManifest: require("../../src/renderer/stem-manifest"), elements: { audioPlayer: { pause() {} } },
    studyOriginalSources: () => sources,
    studyDuration: () => 10, studyRangeError: () => "", pauseStems() {}, stopMetronome() {},
    setStatus() {}, setStudyMessage(message) { messages.push(message); }, requestAnimationFrame(callback) { frame = callback; return 1; }, cancelAnimationFrame() {}
  });
  return { ...loaded, players, messages, state, before, tick: () => frame(), finish: () => finish(), setSources: value => { sources = value; } };
}

test("study playback uses original selected audio and stops precisely at end without mixer changes", async () => {
  const env = setup(); assert.equal(await env.playStudySelection(), true);
  assert.equal(env.players[0].src, "original-other"); assert.equal(env.players[0].currentTime, 2.25);
  assert.equal(env.players[0].volume, .4); assert.equal(env.players[0].playbackRate, .75);
  env.players[0].currentTime = 3; env.tick();
  assert.equal(env.players[0].paused, true); assert.equal(env.isStudyPlaying(), false);
  assert.deepEqual(plain({ solo: env.state.soloStem, stems: env.state.stemPlayers }), env.before);
});

test("loop seeks back to selection start and settings update during playback", async () => {
  const env = setup(); await env.playStudySelection({ loop: true });
  env.players[0].currentTime = 3; env.tick(); assert.equal(env.players[0].currentTime, 2.25);
  env.state.masterVolume = .2; env.applyStudyPlaybackSettings(); assert.equal(env.players[0].volume, .2);
  env.stopStudyPlayback(); assert.equal(env.players[0].paused, true);
});

test("late play promise cannot restart players after navigation stops a study", async () => {
  const env = setup({ deferred: true });
  const pending = env.playStudySelection(); env.stopStudyPlayback(); env.finish();
  assert.equal(await pending, false); assert.equal(env.players[0].paused, true);
});

test("playback feedback and source failures appear in the Local Study panel", async () => {
  const env = setup(); await env.playStudySelection({ loop: true });
  assert.match(env.messages.at(-1), /Looping/);
  env.players[0].events.error();
  assert.match(env.messages.at(-1), /Unable to play source other/);
  assert.equal(env.isStudyPlaying(), false);
});

test("media events enforce boundaries when animation frames are suspended", async () => {
  const env = setup(); await env.playStudySelection();
  env.players[0].currentTime = 3;
  env.players[0].events.timeupdate?.();
  assert.equal(env.players[0].paused, true);
  assert.equal(env.isStudyPlaying(), false);
  await env.playStudySelection({ loop: true });
  env.players[1].currentTime = 3;
  env.players[1].events.timeupdate?.();
  assert.equal(env.players[1].currentTime, 2.25);
  env.players[1].currentTime = 10;
  env.players[1].events.ended?.();
  assert.equal(env.players[1].currentTime, 2.25);
  env.stopStudyPlayback();
});

test("playing a former stem take stops when the selected source is replaced, including background media events", async () => {
  const env = setup(); await env.playStudySelection({ loop: true });
  env.setSources({ other: { url: "replacement-other" } });
  env.players[0].events.timeupdate();
  assert.equal(env.players[0].paused, true);
  assert.equal(env.isStudyPlaying(), false);
  assert.match(env.messages.at(-1), /source|take/i);
});

test("Passage Lab stops a replaced take even when its path and ID are reused", async () => {
  for (const isWebRuntime of [false, true]) {
    const env = setup();
    env.context.window = { chordPilot: { isWebRuntime } };
    const other = { id:"same", path:"same.wav", url:"same", content_sha256:"a".repeat(64) };
    env.setSources({ other });
    await env.playStudySelection({ loop:true });
    other.content_sha256 = "b".repeat(64);
    env.players[0].events.timeupdate();
    assert.equal(env.isStudyPlaying(), false);
    assert.match(env.messages.at(-1), /take changed/i);
  }
});

test("late playback startup cannot begin an obsolete source, but unchanged source refresh is safe", async () => {
  const env = setup({ deferred: true });
  const pending = env.playStudySelection();
  env.setSources({ other: { url: "replacement-other" } }); env.finish();
  assert.equal(await pending, false);
  assert.equal(env.players[0].paused, true);
  const second = setup(); await second.playStudySelection();
  second.setSources({ other: { url: "original-other", duration: 10 } });
  second.tick();
  assert.equal(second.isStudyPlaying(), true);
});

test("desktop study playback detects a changed local path even when an imported id stays the same", async () => {
  const env = setup();
  env.setSources({ other: { id: "imported-id", path: "take-a.wav", url: "file:///take-a.wav" } });
  await env.playStudySelection({ loop: true });
  env.setSources({ other: { id: "imported-id", path: "take-b.wav", url: "file:///take-b.wav" } });
  env.players[0].events.timeupdate();
  assert.equal(env.players[0].paused, true);
  assert.equal(env.isStudyPlaying(), false);
  assert.match(env.messages.at(-1), /source|take/i);
});

test("study stops every selected lane when the secondary decoder ends before the selected interval", async () => {
 const env=setup();
 env.state.study.draft.sources=["other","full_mix"];
 assert.equal(await env.playStudySelection({loop:true}),true);
 env.players[0].currentTime=2.6;
 env.players[1].currentTime=2.6;env.players[1].ended=true;
 env.players[1].events.ended?.();
 assert.equal(env.isStudyPlaying(),false);
 assert.ok(env.players.every(p=>p.paused));
 assert.match(env.messages.at(-1),/full_mix.*interval|full_mix.*ended/i);
});

test("study does not loop a master decoder that ended before the selected interval", async () => {
 const env=setup();await env.playStudySelection({loop:true});
 env.players[0].currentTime=2.6;env.players[0].ended=true;
 env.players[0].events.ended();
 assert.equal(env.isStudyPlaying(),false);
 assert.ok(env.players[0].paused);
 assert.match(env.messages.at(-1),/other.*interval|other.*ended/i);
});

test("final timeupdate or frame cannot seek an early-ended lane past its failure", async () => {
  for (const index of [0, 1]) {
    const env = setup();
    env.state.study.draft.sources = ["other", "full_mix"];
    await env.playStudySelection({ loop: true });
    env.players[0].currentTime = 2.8;
    env.players[index].currentTime = 2.6;
    env.players[index].ended = true;
    if (index) env.tick();
    else env.players[0].events.timeupdate();
    assert.equal(env.isStudyPlaying(), false);
    assert.match(env.messages.at(-1), index ? /full_mix.*ended/ : /other.*ended/);
  }
});

test("a queued ended event after a valid loop seek does not stop the next pass", async () => {
  const env = setup();
  await env.playStudySelection({loop:true});
  const master = env.players[0];
  master.currentTime = 3;
  master.ended = true;
  master.events.timeupdate();
  assert.equal(master.currentTime, 2.25);
  master.ended = false;
  master.events.ended();
  assert.equal(env.isStudyPlaying(), true);
  env.stopStudyPlayback();
});

test("an advancing secondary lane cannot play beyond the selected interval behind a stalled master", async () => {
  for (const loop of [false, true]) {
    const env = setup();
    env.state.study.draft.sources = ["other", "full_mix"];
    await env.playStudySelection({loop});
    env.players[0].currentTime = 2.85;
    env.players[1].currentTime = 3.02;
    env.players[1].events.timeupdate?.();
    assert.equal(env.isStudyPlaying(), loop);
    if (loop) assert.ok(env.players.every(p => p.currentTime === 2.25));
    else assert.ok(env.players.every(p => p.paused));
    env.stopStudyPlayback();
  }
});

test("a decoder's revised duration is checked without restarting valid lanes", async () => {
 const env=setup();env.state.study.draft.sources=["other","full_mix"];
 await env.playStudySelection({loop:true});
 const p=env.players[1];p.currentTime=2.7;p.duration=3.1;p.events.durationchange?.();
 assert.equal(p.currentTime,2.7);assert.equal(env.isStudyPlaying(),true);
 p.duration=2.8;p.events.durationchange?.();
 assert.equal(env.isStudyPlaying(),false);assert.match(env.messages.at(-1),/full_mix.*interval/);
});

test('Space cancels a pending Passage Lab startup instead of launching another take', async () => {
  const env=setup({deferred:true});
  const pending=env.playStudySelection({loop:true});let starts=0,prevented=0;
  const {handleKeyboardShortcut}=loadScript('src/renderer/keyboard.js',['handleKeyboardShortcut'],{
    state:{currentView:'song',editorPanel:'study'},isStudyPlaying:env.isStudyPlaying,
    stopStudyPlayback:env.stopStudyPlayback,playStudySelection(){starts++;}
  });
  handleKeyboardShortcut({code:'Space',key:' ',target:{tagName:'DIV'},preventDefault(){prevented++;}});
  assert.equal(prevented,1);assert.equal(starts,0);
  env.finish();assert.equal(await pending,false);
  assert.ok(env.players.every(p=>p.paused));assert.equal(env.isStudyPlaying(),false);
});

test('master and arrangement volume/speed changes reach an active study on every audio lane',async()=>{
 const env=setup();env.state.study.draft.sources=['other','full_mix'];await env.playStudySelection();
 env.state.stemPlayers=[];const nodes=new Proxy({}, {get:(x,k)=>x[k] ||= {}});
 const {applyMasterVolume,applyPlaybackRate}=loadScript('src/renderer/shell.js',['applyMasterVolume','applyPlaybackRate'],{
   state:env.state,elements:nodes,studyElement:key=>nodes[key],applyStudyPlaybackSettings:env.applyStudyPlaybackSettings
 });
 env.state.masterVolume=.19;applyMasterVolume();
 env.state.playbackRate=1.25;applyPlaybackRate();
 for(const p of env.players){assert.equal(p.volume,.19);assert.equal(p.playbackRate,1.25);}
 assert.equal(nodes.studyVolumeInput.value,'0.19');assert.equal(nodes.studySpeedInput.value,'1.25');
 env.stopStudyPlayback();
});

test('a boundary frame cannot move the UI cursor after navigation invalidates its playing take',async()=>{
 const env=setup();const positions=[];env.context.syncPrototypeStudyCursor=t=>positions.push(t);
 await env.playStudySelection();
 env.players[0].currentTime=2.5;env.tick();assert.deepEqual(positions,[2.5]);
 env.setSources({other:{url:'different-source'}});env.players[0].currentTime=2.67;env.tick();
 assert.equal(env.isStudyPlaying(),false);assert.deepEqual(positions,[2.5]);
});

test("rounded final endpoint agrees with early-EOF tolerance but a source ending before the selection never plays",async()=>{
 for(const [start,duration,ok] of [[8,9.9996,true],[8,9.94,false],[9.99,9.98,false]]){
  const env=setup();Object.assign(env.state.study.draft,{start,end:10});await env.playStudySelection({loop:true});
  const p=env.players[0];p.duration=duration;p.events.loadedmetadata();assert.equal(env.isStudyPlaying(),ok);
  if(ok){p.currentTime=duration;p.ended=true;p.events.ended();assert.equal(p.currentTime,start);}
  env.stopStudyPlayback();
 }
});

test("unequal startup readiness cannot consume a short comparison before every lane is ready",async()=>{
 for(const reverse of [false,true]){
  const env=setup({perLane:true});env.state.study.draft.sources=["other","full_mix"];
  const pending=env.playStudySelection();const [first,last]=reverse?[...env.players].reverse():env.players;
  assert.ok(env.players.every(p=>p.muted));
  first.ready();await new Promise(resolve=>setImmediate(resolve));assert.equal(first.paused,true);
  first.currentTime=3.05;first.events.timeupdate();assert.equal(env.isStudyPlaying(),true);
  last.ready();assert.equal(await pending,true);
  assert.ok(env.players.every(p=>!p.muted&&!p.paused&&p.currentTime===2.25));
  env.stopStudyPlayback();
 }
});

test("slow restart of a comparison loop mutes every lane and defers drift and boundary checks until ready",async()=>{
 for(const slowIndex of [0,1]){
  const env=setup();env.state.study.draft.sources=["other","full_mix"];
  await env.playStudySelection({loop:true});const slow=env.players[slowIndex],fast=env.players[1-slowIndex];
  let completed;const play=slow.play.bind(slow);let pending=true;slow.play=()=>{slow.paused=false;return pending?new Promise(r=>completed=()=>{pending=false;r();}):play();};
  fast.currentTime=3;fast.events.timeupdate();await new Promise(r=>setImmediate(r));
  assert.ok(env.players.every(p=>p.muted));assert.ok(fast.paused);
  fast.currentTime=2.88;slow.currentTime=2.25;env.tick();assert.equal(slow.currentTime,2.25);assert.equal(fast.currentTime,2.88);
  completed();await new Promise(r=>setImmediate(r));assert.ok(env.players.every(p=>!p.muted&&!p.paused&&p.currentTime===2.25));
  env.stopStudyPlayback();
 }
});

test("cancel, source replacement, or rejected decoder during pending loop restart releases both lanes",async()=>{
 for(const mode of ["stop","replace","error"]){
  const env=setup();env.state.study.draft.sources=["other","full_mix"];await env.playStudySelection({loop:true});
  const [one,two]=env.players;let resolve,reject;
  two.play=()=>new Promise((r,j)=>{resolve=r;reject=j;});
  one.currentTime=3;one.events.timeupdate();await new Promise(r=>setImmediate(r));
  if(mode==="stop")env.stopStudyPlayback();
  if(mode==="replace"){env.setSources({other:{url:"replacement-other"},full_mix:{url:"original-mix"}});env.tick();}
  if(mode==="error")reject(Error("decode error"));else resolve();
  await new Promise(r=>setImmediate(r));
  assert.equal(env.isStudyPlaying(),false);assert.ok(env.players.every(p=>p.paused&&!p.src));
 }
});

test("study speed uses the same decoder default rate and pitch preservation as main/review playback",async()=>{
 const env=setup();env.state.study.draft.sources=["other","full_mix"];
 const context=env.context;const {setMediaPlaybackRate}=loadScript("src/renderer/shell.js",["setMediaPlaybackRate"],{});
 context.setMediaPlaybackRate=setMediaPlaybackRate;
 await env.playStudySelection({loop:true});
 assert.ok(env.players.every(p=>p.defaultPlaybackRate===.75));
 env.players.forEach(p=>{p.preservesPitch=false;p.mozPreservesPitch=false;p.webkitPreservesPitch=false;});
 env.state.playbackRate=1.5;env.applyStudyPlaybackSettings();
 for(const p of env.players)assert.equal(p.defaultPlaybackRate,1.5),assert.equal(p.playbackRate,1.5),assert.ok(p.preservesPitch&&p.mozPreservesPitch&&p.webkitPreservesPitch);
 env.stopStudyPlayback();
});

test("the final playback release keeps all comparison lanes silent until the last decoder starts", async()=>{
 for(const phase of ["startup","loop"]){
  const env=setup({perLane:phase==="startup"});env.state.study.draft.sources=["other","full_mix"];
  let startup=env.playStudySelection({loop:true});
  const [fast,slow]=env.players;
  let finish,last=0;
  const slowPlay=slow.play.bind(slow);
  if(phase==="startup"){
   const firstFast=fast.ready,firstSlow=slow.ready;
   slow.play=()=>new Promise(resolve=>finish=()=>{slow.paused=false;resolve();});
   firstFast();firstSlow();
  }else{
   await startup;
   slow.play=()=>{if(++last===1)return slowPlay();return new Promise(resolve=>finish=()=>{slow.paused=false;resolve();});};
   fast.currentTime=3;fast.events.timeupdate();
  }
  await new Promise(r=>setImmediate(r));
  assert.equal(typeof finish,"function");
  assert.ok(env.players.every(p=>p.muted),phase);
  fast.currentTime=2.44;
  finish();await startup;await new Promise(r=>setImmediate(r));
  assert.ok(env.players.every(p=>!p.muted&&!p.paused&&p.currentTime===2.25),phase);
  env.stopStudyPlayback();
 }
});

test("cancelling during final release does not publish or resume a retired comparison",async()=>{
 for(const mode of ["stop","replace","reject"]){
  const env=setup({perLane:true});env.state.study.draft.sources=["other","full_mix"];
  const pending=env.playStudySelection({loop:true});
  const [fast,slow]=env.players;
  let resolve,reject;
  const firstFast=fast.ready,firstSlow=slow.ready;
  slow.play=()=>new Promise((r,j)=>{resolve=()=>{slow.paused=false;r();};reject=j;});
  firstFast();firstSlow();await new Promise(r=>setImmediate(r));
  assert.ok(env.players.every(p=>p.muted));
  if(mode==="stop")env.stopStudyPlayback();
  if(mode==="replace")env.setSources({other:{url:"replacement"},full_mix:{url:"original-mix"}});
  if(mode==="reject")reject(Error("second play failed"));else resolve();
  assert.equal(await pending,false);
  assert.ok(env.players.every(p=>p.paused&&!p.src));
  assert.equal(env.isStudyPlaying(),false);
 }
});

test("a decoder ending during silent final release must restart before any lane becomes audible",async()=>{
 for(const phase of ["startup","loop"]){
  const env=setup({perLane:phase==="startup"});env.state.study.draft.sources=["other","full_mix"];
  const pending=env.playStudySelection({loop:phase==="loop"});const [fast,slow]=env.players;
  let finish,restarts=0,calls=0;
  const slowPlay=slow.play.bind(slow),fastPlay=fast.play.bind(fast);
  if(phase==="startup"){
   slow.play=()=>new Promise(resolve=>finish=()=>{slow.paused=false;resolve();});
   fast.ready();slow.ready();
  }else{
   await pending;
   slow.play=()=>++calls===1?slowPlay():new Promise(resolve=>finish=()=>{slow.paused=false;resolve();});
   fast.currentTime=3;fast.events.timeupdate();
  }
  await new Promise(r=>setImmediate(r));assert.equal(typeof finish,"function");
  fast.play=()=>{restarts++;fast.ended=false;return fastPlay();};
  fast.currentTime=10;fast.paused=true;fast.ended=true;fast.events.ended();
  assert.ok(env.players.every(p=>p.muted));
  finish();assert.equal(await pending,true);await new Promise(r=>setImmediate(r));
  assert.equal(restarts,1,phase);
  assert.ok(env.players.every(p=>!p.paused&&!p.muted&&p.currentTime===2.25),phase);
  env.stopStudyPlayback();
 }
});

test("early EOF during the final silent release is not hidden by rewinding",async()=>{
 const env=setup({perLane:true});env.state.study.draft.sources=["other","full_mix"];
 const pending=env.playStudySelection();const [fast,slow]=env.players;
 let finish;slow.play=()=>new Promise(r=>finish=()=>{slow.paused=false;r();});
 fast.ready();slow.ready();await new Promise(r=>setImmediate(r));
 fast.currentTime=2.6;fast.ended=true;fast.paused=true;fast.events.ended();
 finish();assert.equal(await pending,false);assert.match(env.messages.at(-1),/other.*ended.*interval/);
 assert.ok(env.players.every(p=>p.paused&&!p.src));
});

test("cancellation or take replacement during final-release recovery cannot restart old lanes",async()=>{
 for(const mode of ["stop","replace","ends-again"]){
  const env=setup({perLane:true});env.state.study.draft.sources=["other","full_mix"];
  const pending=env.playStudySelection();const [fast,slow]=env.players;
  let finish,recover;
  slow.play=()=>new Promise(r=>finish=()=>{slow.paused=false;r();});
  fast.ready();slow.ready();await new Promise(r=>setImmediate(r));
  fast.play=()=>new Promise(r=>recover=()=>{fast.ended=false;fast.paused=false;r();});
  fast.currentTime=10;fast.ended=true;fast.paused=true;fast.events.ended();
  finish();await new Promise(r=>setImmediate(r));
  assert.equal(typeof recover,"function");assert.ok(env.players.every(p=>p.muted));
  if(mode==="stop")env.stopStudyPlayback();
  if(mode==="replace")env.setSources({other:{url:"replacement"},full_mix:{url:"original-mix"}});
  if(mode==="ends-again"){slow.ended=true;slow.paused=true;slow.currentTime=10;slow.events.ended();}
  recover();assert.equal(await pending,false);
  assert.ok(env.players.every(p=>p.paused&&!p.src));assert.equal(env.isStudyPlaying(),false);
 }
});

test("Passage Lab does not double the same relinked source under two lane names", async () => {
  for (const pair of [
    [{url:"file:///kit.wav"}, {url:"file:///kit.wav"}],
    [{url:"blob:a",id:"shared-take"}, {url:"blob:b",id:"shared-take"}],
    [{url:"blob:a",path:"/kits/shared.wav"}, {url:"blob:b",path:"/kits/shared.wav"}]
  ]) {
    const env=setup();
    env.state.study.draft.sources=["bass","other"];
    env.setSources({bass:pair[0],other:pair[1]});
    assert.equal(await env.playStudySelection({loop:true}),false);
    assert.equal(env.players.length,0);
    assert.match(env.messages.at(-1), /same audio|distinct sources/i);
  }
  const env=setup();
  env.state.study.draft.sources=["bass","other"];
  env.setSources({bass:{url:"blob:a",path:"/bass/take.wav"},other:{url:"blob:b",path:"/other/take.wav"}});
  assert.equal(await env.playStudySelection({loop:true}),true);
  assert.equal(env.players.length,2);
  env.stopStudyPlayback();
});

test("a mid-comparison decoder stall parks both lanes at the last common source time and resumes only when ready",async()=>{
 const e=setup();e.state.study.draft.sources=['other','full_mix'];await e.playStudySelection({loop:true});
 const [a,b]=e.players;Object.assign(a,{readyState:4,currentTime:2.64});Object.assign(b,{readyState:2,currentTime:2.60});
 b.events.waiting?.();assert.ok(a.paused&&b.paused&&a.muted&&b.muted);
 e.tick();assert.equal(b.currentTime,2.60);a.events.canplay?.();assert.ok(a.paused);
 b.readyState=4;b.events.canplay?.();await new Promise(setImmediate);
 assert.ok(!a.paused&&!b.paused&&!a.muted&&!b.muted);assert.equal(a.currentTime,2.60);assert.equal(b.currentTime,2.60);
});

test("ready events from a stopped comparison cannot revive buffered audio",async()=>{
 const e=setup();e.state.study.draft.sources=['other','full_mix'];await e.playStudySelection();
 const [a,b]=e.players;Object.assign(a,{readyState:4,currentTime:2.64});Object.assign(b,{readyState:2,currentTime:2.60});
 b.events.waiting?.();assert.ok(a.paused&&b.paused);e.stopStudyPlayback();b.readyState=4;b.events.canplay?.();await new Promise(setImmediate);
 assert.equal(e.isStudyPlaying(),false);assert.ok(a.paused&&b.paused);
});

test("an unseekable resumed comparison never jumps to zero to correct a large clock mismatch",async()=>{
 const e=setup();e.state.study.draft.sources=['other','full_mix'];await e.playStudySelection({loop:true});
 const [a,b]=e.players;Object.assign(a,{readyState:4,currentTime:2.81,seekable:{length:0}});Object.assign(b,{readyState:2,currentTime:2.56,seekable:{length:0}});
 b.events.waiting?.();b.readyState=4;b.events.canplay?.();await new Promise(setImmediate);
 assert.equal(e.isStudyPlaying(),false);assert.ok(a.paused&&b.paused&&a.muted&&b.muted);assert.match(e.messages.at(-1),/could not resume together/);
});

test("recovery stays silent during a source seek even after every play promise would resolve",async()=>{
 const e=setup();e.state.study.draft.sources=['other','full_mix'];await e.playStudySelection();
 const [a,b]=e.players;Object.assign(a,{currentTime:2.65,readyState:4});Object.assign(b,{currentTime:2.60,readyState:2});
 b.events.waiting();let t=a.currentTime,writes=0;Object.defineProperty(a,'currentTime',{get:()=>t,set:v=>{t=v;a.seeking=true;writes++;}});
 b.readyState=4;b.events.canplay();await new Promise(setImmediate);
 assert.ok(a.paused&&b.paused&&a.muted&&b.muted);e.tick();a.events.canplay();assert.equal(writes,1);
 a.seeking=false;a.events.seeked();await new Promise(setImmediate);assert.ok(!a.paused&&!b.paused&&!a.muted&&!b.muted);
});

test("ordinary comparison never assigns a drift seek to pending or unseekable lanes",async()=>{
 const e=setup();e.state.study.draft.sources=['other','full_mix'];await e.playStudySelection();
 const [a,b]=e.players;a.currentTime=2.65;b.currentTime=2.4;b.seeking=true;e.tick();assert.equal(b.currentTime,2.4);
 b.seeking=false;b.seekable={length:0};e.tick();assert.equal(b.currentTime,2.4);assert.ok(!e.isStudyPlaying());assert.match(e.messages.at(-1),/could not stay together/);
});

for (const lanes of [1, 2]) test("a non-seekable "+lanes+"-lane source cannot report playing a later interval", async () => {
  const e = setup({perLane:true}); if (lanes === 2) e.state.study.draft.sources = ["other","full_mix"];
  const pending=e.playStudySelection({loop:true});
  for(const p of e.players) {
    p.seekable={length:1,start:()=>0,end:()=>0};
    Object.defineProperty(p,"currentTime",{get:()=>0,set:()=>{}});
    p.ready();
  }
  assert.equal(await pending,false); assert.ok(e.players.every(p=>p.paused));
  assert.match(e.messages.at(-1),/seek|selected interval/i);
});

test("initial comparison release waits for its final decoder seek before unmuting",async()=>{
 const e=setup({perLane:true});e.state.study.draft.sources=["other","full_mix"];
 let finished=false;const opening=e.playStudySelection({loop:true}).then(x=>{finished=true;return x;});
 const [fast,slow]=e.players;let t=slow.currentTime;let write=0;
 Object.defineProperty(slow,'currentTime',{get:()=>t,set:v=>{t=v;if(++write>=2){slow.seeking=true;slow.readyState=1;}}});
 fast.ready();slow.ready();
 await new Promise(r=>setImmediate(r));
 assert.equal(finished,false,"final seek is not a playable comparison yet");
 assert.ok(e.players.every(p=>p.muted));
 slow.seeking=false;slow.readyState=4;slow.events.seeked?.();
 assert.equal(await opening,true);
 assert.ok(e.players.every(p=>!p.muted&&!p.paused));
 e.stopStudyPlayback();
});
test("a stop during final seek alignment cannot reopen or unmute old audition players",async()=>{
 const e=setup({perLane:true});e.state.study.draft.sources=["other","full_mix"];
 const opening=e.playStudySelection({loop:true});
 const [fast,slow]=e.players;let t=slow.currentTime;let write=0;
 Object.defineProperty(slow,'currentTime',{get:()=>t,set:v=>{t=v;if(++write>=2){slow.seeking=true;slow.readyState=1;}}});
 fast.ready();slow.ready();await new Promise(r=>setImmediate(r));e.stopStudyPlayback();
 slow.seeking=false;slow.readyState=4;
 assert.equal(await opening,false);
 assert.ok(e.players.every(p=>p.paused&&p.muted));
});

test("loop restart does not release a fast comparison while the final rewind is unresolved",async()=>{
 const e=setup();e.state.study.draft.sources=["other","full_mix"];assert.equal(await e.playStudySelection({loop:true}),true);
 const [fast,slow]=e.players;let t=slow.currentTime;let writes=0;
 Object.defineProperty(slow,'currentTime',{get:()=>t,set:v=>{t=v;if(++writes>=3){slow.seeking=true;slow.readyState=1;}}});
 fast.currentTime=3;fast.events.timeupdate();await new Promise(r=>setImmediate(r));
 assert.ok(e.players.every(p=>p.muted&&p.paused));
 slow.seeking=false;slow.readyState=4;slow.events.seeked();
 await new Promise(r=>setTimeout(r,35));
 assert.ok(e.players.every(p=>!p.muted&&!p.paused));
 e.stopStudyPlayback();
});
