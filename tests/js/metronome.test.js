const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadScript, plain } = require("./helpers/load-script");

function load(chart, inputs = {}) {
  const state = { chart, metronomeVolume: 0.45 };
  return loadScript("src/renderer/metronome.js", [
    "metronomeBeatsPerBar", "metronomeSecondsPerBeat", "collectMetronomeTicks",
    "collectGridMetronomeTicks", "playMetronomeClick"
  ], {
    state,
    elements: {
      timeInput: { value: inputs.time || "4/4" },
      tempoInput: { value: inputs.tempo || "120" },
      audioPlayer: { paused: true }
    },
    window: {},
    setStatus: (message) => { state.status = message; }
  });
}

test("rate changes before audio setup tolerate an unavailable metronome starter", () => {
  const state = { playbackRate: 1.25, stemPlayers: [] };
  const elements = new Proxy({ audioPlayer: {} }, { get: (o, k) => o[k] ||= {} });
  const { cancelPendingMetronomeTicks } = loadScript("src/renderer/metronome.js",
    ["cancelPendingMetronomeTicks"], { state, elements });
  const { applyPlaybackRate } = loadScript("src/renderer/shell.js", ["applyPlaybackRate"],
    { state, elements, cancelPendingMetronomeTicks });
  applyPlaybackRate();
  assert.equal(elements.audioPlayer.playbackRate, 1.25);
});

test("meter and tempo values are parsed and clamped", () => {
  assert.equal(load({ time_signature: "7/8", tempo: 240 }).metronomeBeatsPerBar(), 7);
  assert.equal(load({ time_signature: "20/4", tempo: 400 }).metronomeBeatsPerBar(), 16);
  assert.equal(load({ time_signature: "bad", tempo: 20 }).metronomeSecondsPerBeat(), 2);
  assert.equal(load(null, { time: "3/4", tempo: "60" }).metronomeBeatsPerBar(), 3);
});

test("fallback ticks stay on the recording clock through a tempo preview and pickup", () => {
  const m = load({tempo: 180, detected_tempo: 120, duration: 1.5,
    bars: [{start: 0, pickup_beats: 1}, {start: .5}]});
  m.context.state.audioPreview = {tempoRate: 1.5};
  const ticks = () => plain(m.collectMetronomeTicks(0, 3)).map(t => [t.time, t.accented]);
  assert.deepEqual(ticks(), [[0, false], [.5, true], [1, false]]);
  m.context.state.chart.bars = [];
  assert.deepEqual(ticks(), [[0, true], [.5, false], [1, false]]);
  delete m.context.state.chart.duration;
  m.context.elements.audioPlayer.duration = 1;
  assert.deepEqual(ticks(), [[0, true], [.5, false], [1, false]]);
});

test("grid ticks include boundaries and accent each bar", () => {
  const m = load(null);
  assert.deepEqual(plain(m.collectGridMetronomeTicks(0.4, 2.1, 0.5, 4)), [
    { time: 0.5, accented: false, key: "grid:1:0.500" },
    { time: 1, accented: false, key: "grid:2:1.000" },
    { time: 1.5, accented: false, key: "grid:3:1.500" },
    { time: 2, accented: true, key: "grid:4:2.000" }
  ]);
});

test("chart-aligned ticks respect bar boundaries and invalid bars", () => {
  const chart = { tempo: 120, time_signature: "4/4", bars: [{ start: 0 }, { start: 2 }, { start: "bad" }] };
  const ticks = plain(load(chart).collectMetronomeTicks(1.4, 2.6));
  assert.deepEqual(ticks.map((tick) => tick.time), [1.5, 2, 2.5]);
  assert.deepEqual(ticks.map((tick) => tick.accented), [false, true, false]);
});

test("metronome follows recorded nonuniform beats and stops at the song end", () => {
  const chart={tempo:120,time_signature:'4/4',duration:4.2,
    beat_times:[.3,.81,1.33,1.87,2.42,3,3.59,4.19,4.8],bars:[{start:.3},{start:2.42}]};
  const ticks=plain(load(chart).collectMetronomeTicks(0,5));
  assert.deepEqual(ticks.map(t=>t.time),[.3,.81,1.33,1.87,2.42,3,3.59,4.19]);
  assert.deepEqual(ticks.filter(t=>t.accented).map(t=>t.time),[.3,2.42]);
});

test("click scheduling validates context and silent volume", () => {
  const m = load(null);
  m.playMetronomeClick(null, 1, true);
  assert.equal(m.context.state.status, "Metronome click could not be scheduled");

  let created = 0;
  const context = { createOscillator: () => { created += 1; return {}; } };
  m.context.state.metronomeVolume = 0;
  m.playMetronomeClick(context, 1, true);
  assert.equal(created, 0);
});

test("bar-start practice clicks follow saved bars, including after a pickup or seek", () => {
  const chart = { time_signature: "3/4", duration: 3.5, beat_times: [0, .5, 1, 1.5, 2, 2.5, 3],
    bars: [{start: 0, pickup_beats: 2}, {start: 1.02}, {start: 2.55}, {start: 3.5}] };
  const m = load(chart);
  m.context.state.metronomeRate = "bar";
  const times = (start) => plain(m.collectMetronomeTicks(start, 4)).map(t => t.time);
  assert.deepEqual(times(0), [1.02, 2.55]);
  assert.deepEqual(times(2), [2.55]);
  m.context.state.chart = {time_signature: "3/4", beat_times: [.1, .48, .87, 1.24, 1.63, 2, 2.38]};
  assert.deepEqual(times(1), [1.24, 2.38]);
  m.context.state.chart = {time_signature: "3/4", tempo: 120};
  assert.deepEqual(times(1), [1.5, 3]);
});

test("switching practice rate during playback cancels the queued beat and can restore it", () => {
  const voices = [];
  const param = { setValueAtTime() {}, exponentialRampToValueAtTime() {} };
  const audio = { currentTime: 10, createGain: () => ({gain: param, connect() {}}),
    createOscillator() {
      const voice = { frequency: param, connect() {}, start(t) { this.when = t; },
        stop(t) { this.cancelled = t === undefined; } };
      voices.push(voice);
      return voice;
    } };
  const state = {metronomeEnabled: true, metronomeVolume: .5,
    chart: {bars: [{start: 0}], beat_times: [0, .5, 1]}};
  const elements = {audioPlayer: {paused: false, currentTime: .4}, metronomeRateInput: {},
    metronomeEnabledInput: {}, metronomeVolumeInput: {}, metronomeVolumeText: {}};
  const m = loadScript("src/renderer/metronome.js", ["startMetronome", "setMetronomeRate"], {
    state, elements, window: {AudioContext: function () {return audio;}, setInterval: () => 1}
  });
  m.startMetronome();
  m.setMetronomeRate("bar");
  assert.equal(elements.metronomeRateInput.value, "bar");
  assert.equal(voices.length, 1);
  assert.equal(voices[0].cancelled, true);
  m.setMetronomeRate("beat");
  assert.equal(voices.length, 2);
  assert.equal(voices[1].when, 10.1);
  assert.equal(voices[1].cancelled, false);
});

test('pickup clicks retain timing without a false downbeat accent',()=>{
  const ticks=plain(load({time_signature:'4/4',tempo:120,duration:3,
    beat_times:[0,.5,1,1.5,2,2.5],bars:[{start:0,pickup_beats:2},{start:1}]}).collectMetronomeTicks(0,3));
  assert.equal(ticks.length,6);
  assert.deepEqual(ticks.filter(t=>t.accented).map(t=>t.time),[1]);
});

test("sampled piano uses nearby recordings at the correct pitch, respects mute, and cleans up", async () => {
  const voices = [];
  let resumes = 0;
  let status = "";
  const state = { masterVolume: 0.5 };
  const context = {
    currentTime: 3, state: "suspended", destination: {},
    resume() { resumes += 1; this.state = "running"; return Promise.resolve(); },
    createDynamicsCompressor() {
      return { threshold: {}, knee: {}, ratio: {}, attack: {}, release: {}, connect() {} };
    },
    createMediaElementSource(audio) {
      const source = { connect() {}, disconnect() { this.disconnected = true; } };
      audio.sourceNode = source; return source;
    },
    createGain() {
      const gain = { gain: { setValueAtTime(value) { gain.peak = value; }, linearRampToValueAtTime(value) { gain.peak = value; }, exponentialRampToValueAtTime() {} },
        connect() {}, disconnect() { this.disconnected = true; } };
      voices.at(-1).gainNode = gain; return gain;
    }
  };
  const m = loadScript("src/renderer/metronome.js", ["playPianoNote", "playPianoNotes"], {
    state, window: { AudioContext: function () { return context; } },
    Audio: function (src) {
      this.src = src; this.play = () => state.failPlay ? Promise.reject(new Error("sample unavailable")) : Promise.resolve(); this.pause = () => { this.paused = true; };
      this.readyState = state.waitForLoad ? 0 : 4;
      this.load = () => { this.playbackRate = this.defaultPlaybackRate ?? 1; };
      this.play = () => { this.played = true; return state.failPlay ? Promise.reject(new Error("sample unavailable")) : Promise.resolve(); };
      voices.push(this);
    }, setTimeout: () => 1, clearTimeout() {}, setStatus(message) { status = message; }
  });
  await m.playPianoNote(69); await m.playPianoNote(60); await m.playPianoNote(61);
  assert.equal(resumes, 1);
  assert.equal(voices[0].src, "./piano-samples/A4.mp3");
  assert.equal(voices[1].src, "./piano-samples/C4.mp3");
  assert.equal(voices[2].src, "./piano-samples/C4.mp3");
  assert.equal(voices[0].playbackRate, 1);
  assert.ok(Math.abs(voices[2].playbackRate - 2 ** (1 / 12)) < 1e-8);
  assert.ok(voices.every((voice) => voice.preservesPitch === false));
  voices[0].onended();
  assert.equal(voices[0].sourceNode.disconnected, true); assert.equal(voices[0].gainNode.disconnected, true);
  await m.playPianoNote(33);
  assert.equal(voices[3].src, "./piano-samples/A1.mp3");
  assert.ok(voices[3].gainNode.peak > voices[0].gainNode.peak, "low notes receive bounded volume compensation");
  assert.ok(voices[3].gainNode.peak <= 1);
  for (let midi = 21; midi <= 108; midi += 1) {
    await m.playPianoNote(midi);
    const voice = voices.at(-1);
    assert.ok(fs.existsSync(path.join(__dirname, '../../src/renderer', voice.src)), voice.src);
    const [, note, octave] = voice.src.match(/(A|C|Ds|Fs)(\d)\.mp3$/);
    const recordedMidi = (Number(octave) + 1) * 12 + { A: 9, C: 0, Ds: 3, Fs: 6 }[note];
    assert.ok(Math.abs(recordedMidi + 12 * Math.log2(voice.playbackRate) - midi) < 1e-8);
    assert.ok(Math.abs(recordedMidi - midi) <= 1);
  }
  state.failPlay = true;
  await m.playPianoNote(60);
  assert.match(status, /sample unavailable/);
  assert.equal(voices.at(-1).paused, true);
  assert.equal(voices.at(-1).sourceNode.disconnected, true);
  state.failPlay = false; state.waitForLoad = true;
  const groupStart = voices.length;
  const playingGroup = m.playPianoNotes([60, 64, 67, 60, 999]);
  const group = voices.slice(groupStart);
  assert.equal(group.length, 3);
  group[0].oncanplay(); group[1].oncanplay();
  await Promise.resolve();
  assert.ok(group.every((voice) => !voice.played), "wait for every recording before starting the chord");
  group[2].oncanplay();
  await playingGroup;
  assert.ok(group.every((voice) => voice.played));
  assert.ok(Math.abs(group[1].playbackRate - 2 ** (1 / 12)) < 1e-8, "loading retains the target pitch");
  assert.ok(group.reduce((sum, voice) => sum + voice.gainNode.peak ** 2, 0) >= voices[0].gainNode.peak ** 2 * .8, "adding voices retains audible group energy");
  state.waitForLoad = false;
  const weightedStart = voices.length;
  await m.playPianoNotes([60, 64], { 60: 0, 64: -20 });
  const compensate = (voice, midi) => voice.gainNode.peak / (1 + Math.max(0, Math.min(1, (65 - midi) / 24)) * .5);
  assert.ok(Math.abs(compensate(voices[weightedStart + 1], 64) / compensate(voices[weightedStart], 60) - .1) < 1e-8,
    '-20 dB uses one tenth of the gain, after the existing bass compensation');
  await m.playPianoNote(60, -20);
  assert.ok(Math.abs(voices.at(-1).gainNode.peak / voices[1].gainNode.peak - .1) < 1e-8,
    'individual quiet notes retain their attenuation');
  const largeGroupStart = voices.length;
  await m.playPianoNotes(Array.from({ length: 12 }, (_, index) => 60 + index));
  assert.ok(voices.slice(largeGroupStart).reduce((sum, voice) => sum + voice.gainNode.peak ** 2, 0) >= voices[0].gainNode.peak ** 2 * .8, "larger detected-note groups remain audible");
  state.waitForLoad = true;
  const failedGroupStart = voices.length;
  const failedGroup = m.playPianoNotes([60, 64]);
  voices[failedGroupStart].onerror();
  await failedGroup;
  assert.ok(voices.slice(failedGroupStart).every((voice) => voice.paused && voice.sourceNode.disconnected && !voice.played));
  const voiceCount = voices.length;
  state.masterVolume = 0;
  m.playPianoNote(60); m.playPianoNote(20); m.playPianoNote(109); m.playPianoNote(NaN);
  assert.equal(voices.length, voiceCount);
});

test("fallback click follows each saved meter and bar's original-clock length, without overfilling the final bar", () => {
  const chart = {tempo:180, detected_tempo:120, time_signature:"4/4", duration:6.1, beat_times:[],
    bars:[{start:0,pickup_beats:2},{start:1,time_signature:"2/4"},{start:2.2,time_signature:"6/8"},{start:5.2}]};
  const m=load(chart);
  m.context.state.audioPreview={tempoRate:1.5};
  const ticks=()=>plain(m.collectMetronomeTicks(0,10)).map(t=>[Number(t.time.toFixed(3)),t.accented]);
  assert.deepEqual(ticks(),[[0,false],[.5,false],[1,true],[1.6,false],[2.2,true],[2.7,false],[3.2,false],[3.7,false],[4.2,false],[4.7,false],[5.2,true],[5.7,false]]);
  m.context.state.metronomeRate="bar";
  assert.deepEqual(ticks(),[[1,true],[2.2,true],[5.2,true]]);
});

test("fallback does not create a ghost tick for a missing bar start",()=>{
  const chart={tempo:120,duration:3,bars:[{start:null},{start:1,time_signature:"2/4"},{start:2,time_signature:"2/4"}]};
  assert.deepEqual(plain(load(chart).collectMetronomeTicks(0,4)).map(t=>t.time),[1,1.5,2,2.5]);
});

test("pending browser seek cancels old clicks and reschedules on the new source clock only",()=>{
  const voices=[];
  const param={setValueAtTime(){},exponentialRampToValueAtTime(){}};
  const ctx={currentTime:10,createGain:()=>({gain:param,connect(){}}),
    createOscillator(){const voice={frequency:param,connect(){},start(t){this.when=t;},stop(t){this.cancelled=t===undefined;}};voices.push(voice);return voice;}};
  const media={paused:false,currentTime:.4,playbackRate:1,seeking:false};
  const state={metronomeEnabled:true,metronomeVolume:.5,chart:{duration:3,bars:[{start:0},{start:2}],beat_times:[0,.5,1,1.5,2,2.5]}};
  const m=loadScript("src/renderer/metronome.js",["startMetronome","scheduleMetronomeTicks","resetMetronomeSchedule"],{
    state,elements:{audioPlayer:media},window:{AudioContext:function(){return ctx;},setInterval:()=>1,clearInterval(){}}
  });
  m.startMetronome();
  assert.equal(voices.length,1);assert.equal(voices[0].when,10.1);
  media.seeking=true;media.currentTime=1.4;
  m.scheduleMetronomeTicks();
  assert.equal(voices[0].cancelled,true);
  assert.equal(voices.length,1,"do not queue another sound during an unsettled seek");
  media.seeking=false;ctx.currentTime=11;media.currentTime=1.4;
  m.scheduleMetronomeTicks();
  assert.equal(voices.length,2);assert.equal(voices[1].when,11.1);
  m.resetMetronomeSchedule();
  state.audioPreview={tempoRate:1.5};media.currentTime=.6;ctx.currentTime=12;
  m.scheduleMetronomeTicks();
  assert.equal(voices.length,3);assert.ok(Math.abs(voices[2].when-(12+(.1/1.5)))<1e-8);
});

test("click look-ahead is bounded by the shorter playable source in both modes",()=>{
  const m=load({tempo:120,duration:4,beat_times:[0,.5,1,1.5,2,2.5,3,3.5],
    bars:[{start:0,pickup_beats:2},{start:1},{start:3}]});
  m.context.state.audioPreview={tempoRate:1.5};
  m.context.elements.audioPlayer.duration=2;
  const times=()=>plain(m.collectMetronomeTicks(0,5)).map(t=>t.time);
  assert.deepEqual(times(),[0,.5,1,1.5,2,2.5]);
  m.context.state.metronomeRate='bar';assert.deepEqual(times(),[1]);
  m.context.state.chart.beat_times=[];
  m.context.state.metronomeRate='beat';
  assert.deepEqual(times(),[0,.5,1,1.5,2,2.5]);
});

test("resetting audio preview keeps fallback metronome on original tempo even if written chart tempo stays changed",()=>{
  const chart={tempo:180,detected_tempo:120,duration:2,bars:[{start:0}]};
  const m=load(chart);
  const ticks=()=>plain(m.collectMetronomeTicks(0,3)).map(t=>t.time);
  m.context.state.audioPreview={tempoRate:1.5};
  assert.deepEqual(ticks(),[0,.5,1,1.5]);
  // resetAudioPreview restores original media URL and nulls the preview,
  // but retains the user's written tempo for notation and exports.
  m.context.state.audioPreview=null;
  assert.deepEqual(ticks(),[0,.5,1,1.5]);
});

test("buffering media cancels future clicks and does not duplicate an already sounded beat on resume",()=>{
  const voices=[];
  const param={setValueAtTime(){},exponentialRampToValueAtTime(){}};
  const ctx={currentTime:10,createGain:()=>({gain:param,connect(){}}),
    createOscillator(){const voice={frequency:param,connect(){},start(t){this.when=t;},stop(t){this.cancelled=t===undefined;}};voices.push(voice);return voice;}};
  const media={paused:false,currentTime:.4,playbackRate:1,seeking:false,readyState:2};
  const state={metronomeEnabled:true,metronomeVolume:.5,chart:{duration:3,bars:[{start:0},{start:2}],beat_times:[0,.5,1,1.5,2,2.5]}};
  const m=loadScript("src/renderer/metronome.js",["startMetronome","scheduleMetronomeTicks"],{
    state,elements:{audioPlayer:media},window:{AudioContext:function(){return ctx;},setInterval:()=>1,clearInterval(){}}
  });
  m.startMetronome();
  assert.equal(voices.length,0,"play requested before future media data is available");
  media.readyState=4;m.scheduleMetronomeTicks();
  assert.equal(voices.length,1);assert.equal(voices[0].when,10.1);
  media.readyState=2;ctx.currentTime=10.02;m.scheduleMetronomeTicks();
  assert.equal(voices[0].cancelled,true);
  assert.equal(voices.length,1,"no new clicks while waiting");
  media.readyState=4;ctx.currentTime=11;m.scheduleMetronomeTicks();
  assert.equal(voices.length,2);assert.equal(voices[1].when,11.1);
  media.readyState=2;media.currentTime=.505;ctx.currentTime=11.105;m.scheduleMetronomeTicks();
  media.readyState=4;ctx.currentTime=12;m.scheduleMetronomeTicks();
  assert.equal(voices.length,2,"a sounded beat remains marked through a stall");
});

test("transport rate changes retime queued clicks but do not replay the immediately preceding sounded click",()=>{
  const voices=[];const param={setValueAtTime(){},exponentialRampToValueAtTime(){}};
  const ctx={currentTime:10,createGain:()=>({gain:param,connect(){}}),
    createOscillator(){const voice={frequency:param,connect(){},start(t){this.when=t;},stop(t){this.cancelled=t===undefined;}};voices.push(voice);return voice;}};
  const media={paused:false,currentTime:.4,playbackRate:1,readyState:4};
  const state={metronomeEnabled:true,metronomeVolume:.5,playbackRate:1,stemPlayers:[],chart:{duration:3,bars:[{start:0}],beat_times:[0,.5,1,1.5]}};
  const elements=new Proxy({audioPlayer:media},{get:(o,k)=>o[k] ||= {}});
  const m=loadScript("src/renderer/metronome.js",["startMetronome","scheduleMetronomeTicks","resetMetronomeSchedule","cancelPendingMetronomeTicks"],{
    state,elements,window:{AudioContext:function(){return ctx;},setInterval:()=>1,clearInterval(){}}
  });
  const {applyPlaybackRate}=loadScript("src/renderer/shell.js",["applyPlaybackRate"],{
    state,elements,resetMetronomeSchedule:m.resetMetronomeSchedule,cancelPendingMetronomeTicks:m.cancelPendingMetronomeTicks,startMetronome:m.startMetronome
  });
  m.startMetronome();assert.equal(voices[0].when,10.1);
  ctx.currentTime=10.02;media.currentTime=.42;state.playbackRate=2;applyPlaybackRate();m.scheduleMetronomeTicks();
  assert.equal(voices[0].cancelled,true);assert.ok(Math.abs(voices[1].when-10.06)<1e-8);
  ctx.currentTime=10.065;media.currentTime=.51;state.playbackRate=1;applyPlaybackRate();m.scheduleMetronomeTicks();
  assert.equal(voices.length,2,"a rate change must preserve the recently sounded click");
});

test("measured pickup pulse is not accented by a missing saved bar anchor",()=>{
  const chart={tempo:120,duration:3,beat_times:[0,.5,1,1.5,2,2.5],bars:[{start:null},{start:1},{start:2.5}]};
  const ticks=plain(load(chart).collectMetronomeTicks(0,4));
  assert.deepEqual(ticks.filter(t=>t.accented).map(t=>t.time),[1,2.5]);
});

test("volume changes cancel queued old-gain clicks and can restore a click before its beat",()=>{
  const voices=[];const param={setValueAtTime(){},exponentialRampToValueAtTime(){}};
  const ctx={currentTime:10,createGain:()=>({gain:param,connect(){}}),
    createOscillator(){const voice={frequency:param,connect(){},start(t){this.when=t;},stop(t){this.cancelled=t===undefined;}};voices.push(voice);return voice;}};
  const media={paused:false,currentTime:.4,playbackRate:1,readyState:4};
  const state={metronomeEnabled:true,metronomeVolume:.5,chart:{duration:3,bars:[{start:0}],beat_times:[0,.5,1,1.5]}};
  const elements=new Proxy({audioPlayer:media},{get:(o,k)=>o[k] ||= {}});
  const m=loadScript("src/renderer/metronome.js",["startMetronome","setMetronomeVolume"],{
    state,elements,window:{AudioContext:function(){return ctx;},setInterval:()=>1,clearInterval(){}}
  });
  m.startMetronome();assert.equal(voices.length,1);assert.equal(voices[0].when,10.1);
  ctx.currentTime=10.02;media.currentTime=.42;m.setMetronomeVolume(0);
  assert.equal(voices[0].cancelled,true,"mute should stop the future audible oscillator");
  assert.equal(voices.length,1);
  ctx.currentTime=10.04;media.currentTime=.44;m.setMetronomeVolume(.3);
  assert.equal(voices.length,2,"restore volume before the scheduled beat");
  assert.ok(Math.abs(voices[1].when-10.1)<1e-8);
});

test("malformed blank and boolean bar anchors never become source-time zero in any mode",()=>{
  const chart={tempo:120,duration:3,beat_times:[0,.5,1,1.5,2,2.5],bars:[
    {start:false},{start:" "},{start:null},{start:"1",time_signature:"2/4"},{start:2,time_signature:"2/4"}]};
  const m=load(chart);const ticks=()=>plain(m.collectMetronomeTicks(0,4));
  assert.deepEqual(ticks().filter(t=>t.accented).map(t=>t.time),[1,2]);
  m.context.state.metronomeRate="bar";
  assert.deepEqual(ticks().map(t=>t.time),[1,2]);
  m.context.state.metronomeRate="beat";chart.beat_times=[];
  assert.deepEqual(ticks().map(t=>t.time),[1,1.5,2,2.5]);
});
