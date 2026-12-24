const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript, plain } = require("./helpers/load-script");

function setup({ deferred = false } = {}) {
  const players = []; const messages = []; let frame; let finish;
  let sources = { other: { url: "original-other" }, full_mix: { url: "original-mix" } };
  class FakeAudio {
    constructor(url) { this.src = url; this.paused = true; this.currentTime = 0; this.duration = 10; this.events = {}; players.push(this); }
    addEventListener(name, callback) { this.events[name] = callback; }
    play() { this.paused = false; return deferred ? new Promise((resolve) => { finish = () => { this.paused = false; resolve(); }; }) : Promise.resolve(); }
    pause() { this.paused = true; }
  }
  const state = { study: { draft: { start: 2.25, end: 3, sources: ["other"] } }, masterVolume: .4, playbackRate: .75, soloStem: "vocals", stemPlayers: [{ muted: true, volume: .9 }], audioPreview: { url: "transposed" } };
  const before = plain({ solo: state.soloStem, stems: state.stemPlayers });
  const loaded = loadScript("src/renderer/study-playback.js", ["playStudySelection", "stopStudyPlayback", "applyStudyPlaybackSettings", "isStudyPlaying"], {
    state, Audio: FakeAudio, elements: { audioPlayer: { pause() {} } },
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
