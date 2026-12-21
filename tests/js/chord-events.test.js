const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript, plain } = require("./helpers/load-script");

const events = loadScript("src/renderer/chord-events.js", ["barChordEvents", "activeChordEvent", "summarizeChordEvents", "splitChordEvent", "mergeChordEvents", "moveChordBoundary", "splitEventsAtBoundary", "shiftChordEventTimes"]);

test('Beat Detail combines measured accompaniment and bass pitches without repeating octaves', () => {
  const cell = { start: 0, end: 1, evidence: { source: 'other', detected_pitches: [{ midi: 63, note: 'Eb4', strength: 1 }] },
    bass_reference: { note: 'Ab', pitch_class: 8, detected_pitches: [{ midi: 32, note: 'Ab1', strength: 1 }] } };
  const event = { start: 0, end: 1, chord: 'Abmaj9', bass_reference: cell.bass_reference, debug: { cells: [cell] } };
  const { stabilizedChordFrame } = loadScript('src/renderer/bars.js', ['stabilizedChordFrame'], {
    state: { chart: { bars: [{ chord_events: [event] }] } }, averageSpectrumFrames: () => null
  });
  const frame = stabilizedChordFrame(event);
  assert.equal(frame.bassMidi, 32);
  assert.equal(frame.evidence.detected_pitches.find(pitch => pitch.midi === 32).strength, .5);
  assert.equal(frame.evidence.detected_pitches.find(pitch => pitch.midi === 63).strength, .5);
  assert.equal(frame.evidence.detected_pitches.some(pitch => pitch.midi === 44), false);
});

test('stabilized keyboard aggregates a contiguous chord across bars and stops at a change', () => {
  const cell = (start, end, note) => ({ start, end, evidence: { source: 'other', detected_notes: [{ note, strength: 1 }] } });
  const first = { start: 0, end: 1, chord: 'Cmaj7', debug: { cells: [cell(0, 1, 'C')] } };
  const second = { start: 1, end: 2, chord: 'Cmaj7', debug: { cells: [cell(1, 2, 'E')] } };
  const next = { start: 2, end: 3, chord: 'G', debug: { cells: [cell(2, 3, 'G')] } };
  const { stabilizedChordFrame } = loadScript('src/renderer/bars.js', ['stabilizedChordFrame'], {
    state: { chart: { bars: [{ chord_events: [first] }, { chord_events: [second, next] }] } },
    averageSpectrumFrames: () => null
  });
  const frame = stabilizedChordFrame(second);
  assert.equal(frame.start, 0); assert.equal(frame.end, 2);
  assert.deepEqual(plain(frame.evidence.detected_notes), [{ note: 'C', strength: .5 }, { note: 'E', strength: .5 }]);
});

test('source averaging preserves weak measured bass pitches for highlighting and playback', () => {
  const cell = { start: 0, end: 1, evidence: { detected_pitches: [{ midi: 63, strength: 1 }] },
    bass_reference: { note: 'Ab', pitch_class: 8, detected_pitches: [{ midi: 32, strength: .03 }, { midi: 44, strength: .97 }] } };
  const event = { start: 0, end: 1, chord: 'Abmaj9', bass_reference: cell.bass_reference, debug: { cells: [cell] } };
  const { stabilizedChordFrame } = loadScript('src/renderer/bars.js', ['stabilizedChordFrame'], {
    state: { chart: { bars: [{ chord_events: [event] }] } }, averageSpectrumFrames: () => null
  });
  const frame = stabilizedChordFrame(event);
  assert.equal(frame.bassMidi, 32);
  assert.equal(frame.evidence.detected_pitches.find(pitch => pitch.midi === 32)?.strength, .015);
});

test('spectrum follows half-beat cells even while the chord and beat stay unchanged', () => {
  const cells = [{ start: 0, end: .25, evidence: { spectrum: { peaks: [] } } }, { start: .25, end: .5, evidence: { spectrum: { peaks: [] } } }];
  const event = { start: 0, end: 1, chord: 'C', debug: { cells } };
  const state = { chart: { duration: 1, beat_times: [0, .5], bars: [{ start: 0, chord: 'C' }] }, selectedIndex: 0, selectedChordEventIndex: 0, activeIndex: -1 };
  let updated = 0;
  const bars = loadScript('src/renderer/bars.js', ['updateActiveBarFromPlayback', 'detailSpectrumFrame'], {
    state, elements: { audioPlayer: { currentTime: .1 } }, hasChart: () => true,
    barChordEvents: () => [event], activeChordEvent: events.activeChordEvent, updateRowState() { updated += 1; }
  });
  bars.updateActiveBarFromPlayback();
  bars.context.elements.audioPlayer.currentTime = .3;
  bars.updateActiveBarFromPlayback();
  assert.equal(updated, 2);
  assert.equal(state.activeBeatNumber, 1);
  assert.equal(bars.detailSpectrumFrame(event, .3).start, .25);
});

test("chord display separates root, raised quality, and slash bass", () => {
  const { chordSymbolParts } = loadScript("src/renderer/bars.js", ["chordSymbolParts"]);
  assert.deepEqual(plain(chordSymbolParts("Eb9sus4")), { root: "E♭", quality: "9sus4", bass: "" });
  assert.deepEqual(plain(chordSymbolParts("Db/Eb")), { root: "D♭", quality: "", bass: "E♭" });
  assert.deepEqual(plain(chordSymbolParts("F#m7b5")), { root: "F♯", quality: "m7♭5", bass: "" });
  assert.deepEqual(plain(chordSymbolParts("N.C.")), { root: "N.C.", quality: "", bass: "" });
});

test("legacy bars produce a non-mutating one-event view", () => {
  const bar = { start: 0, chord: "C", confidence: 0.7 };
  assert.deepEqual(plain(events.barChordEvents(bar, 2)), [{ start: 0, end: 2, chord: "C", confidence: 0.7 }]);
  assert.equal(Object.hasOwn(bar, "chord_events"), false);
});

test("event selection includes a boundary in the event starting there", () => {
  const items = [{ start: 0, end: 1, chord: "C" }, { start: 1, end: 2, chord: "G" }];
  assert.equal(events.activeChordEvent(items, 1), 1);
  assert.equal(events.activeChordEvent(items, 2), -1);
});

test("summary picks the longest event and keeps the earliest on ties", () => {
  assert.equal(events.summarizeChordEvents([{ start: 0, end: 1, chord: "C" }, { start: 1, end: 2, chord: "G" }]).chord, "C");
  assert.equal(events.summarizeChordEvents([{ start: 0, end: 0.5, chord: "C" }, { start: 0.5, end: 2, chord: "G" }]).chord, "G");
});

test("malformed and overlapping events fall back without mutating source", () => {
  const source = [{ start: 0, end: 1, chord: "C", alternatives: [] }, { start: 0.5, end: 2, chord: "G" }];
  const bar = { start: 0, chord: "Am", chord_events: source };
  assert.deepEqual(plain(events.barChordEvents(bar, 2)), [{ start: 0, end: 2, chord: "Am" }]);
  assert.equal(source[0].end, 1);
  const gap = [{ start: 0, end: .5, chord: "C" }, { start: .6, end: 2, chord: "G" }];
  assert.deepEqual(plain(events.barChordEvents({ start: 0, chord: "Am", chord_events: gap }, 2)), [{ start: 0, end: 2, chord: "Am" }]);
  assert.equal(events.activeChordEvent([{ start: 0, end: 2, chord: "" }], 1), -1);
});

test("event copies retain evidence and alternatives", () => {
  const input = [{ start: 0, end: 1, chord: "C", alternatives: [{ chord: "Am", score: 0.2 }], evidence: { pitches: ["C"] } }];
  const copied = events.barChordEvents({ start: 0, chord: "C", chord_events: input }, 1);
  assert.deepEqual(plain(copied[0].evidence), { pitches: ["C"] });
  assert.notEqual(copied[0], input[0]);
});

test("event splits, boundary moves, and merges preserve intervals and stale evidence", () => {
  const source = [{ start: 0, end: 2, chord: "C", evidence: { pitches: ["C"] }, alternatives: [{ chord: "Am", score: .4 }] }];
  const split = events.splitChordEvent(source, 0, 1);
  assert.deepEqual(plain(split.map(({ start, end }) => [start, end])), [[0, 1], [1, 2]]);
  assert.equal(split[0].evidence_stale, true);
  assert.deepEqual(plain(source.map(({ start, end }) => [start, end])), [[0, 2]]);
  const moved = events.moveChordBoundary(split, 0, 1.25);
  assert.deepEqual(plain(moved.map(({ start, end }) => [start, end])), [[0, 1.25], [1.25, 2]]);
  const merged = events.mergeChordEvents(moved, 0);
  assert.deepEqual(plain(merged.map(({ start, end, chord }) => [start, end, chord])), [[0, 2, "C"]]);
  assert.equal(merged[0].evidence_stale, true);
  assert.equal(merged[0].alternatives[0].chord, "Am");
  const short = events.moveChordBoundary([{ start: 0, end: .04, chord: "C" }, { start: .04, end: .08, chord: "G" }], 0, .06);
  assert.equal(short[0].end, .04);
  assert.equal(events.mergeChordEvents([{ start: 0, end: .04, chord: "C" }, { start: .04, end: .08, chord: "G" }], 0).length, 1);
});

test("splitting a musical bar repartitions crossing events and deep copies evidence", () => {
  const source = [{ start: 0, end: 2, chord: "C", evidence: { source: "analysis" }, alternatives: [{ chord: "Am" }] }];
  const [left, right] = events.splitEventsAtBoundary(source, 1);
  assert.deepEqual(plain(left.map(({ start, end }) => [start, end])), [[0, 1]]);
  assert.deepEqual(plain(right.map(({ start, end }) => [start, end])), [[1, 2]]);
  assert.notEqual(left[0], right[0]);
  right[0].alternatives[0].chord = "G";
  assert.equal(left[0].alternatives[0].chord, "Am");
});

test("beat detail follows the active playback chord and beat", () => {
  const state = { chart: { duration: 2, beat_times: [0, .5, 1, 1.5], bars: [{ start: 0, chord: "C", chord_events: [{ start: 0, end: 1, chord: "C" }, { start: 1, end: 2, chord: "G", alternatives: [{ chord: "D", score: .3 }] }] }] }, selectedIndex: -1, activeIndex: -1, selectedChordEventIndex: 0, activeBeatNumber: 0, audioPreview: { tempoRate: 2 } };
  let updated = 0;
  const bars = loadScript("src/renderer/bars.js", ["getSelectedChordEvent", "selectedChordTarget", "syncBarChordSummary", "selectBar", "updateActiveBarFromPlayback", "beatNumberAtTime"], {
    state, barChordEvents: events.barChordEvents, activeChordEvent: events.activeChordEvent, summarizeChordEvents: events.summarizeChordEvents,
    hasChart: () => true, elements: { audioPlayer: { currentTime: .5, duration: 2 } }, syncStemTimes() {}, updateRowState() { updated += 1; }
  });
  bars.updateActiveBarFromPlayback();
  assert.equal(state.activeIndex, 0);
  assert.equal(state.activeChordEventIndex, 1);
  assert.equal(state.selectedIndex, 0);
  assert.equal(state.selectedChordEventIndex, 1);
  assert.equal(state.activeBeatNumber, 3);
  assert.equal(bars.beatNumberAtTime(0, 1.6), 4);
  bars.context.elements.audioPlayer.currentTime = .8;
  bars.updateActiveBarFromPlayback();
  assert.equal(state.activeBeatNumber, 4);
  assert.equal(updated, 2);
  state.selectedChordEventIndex = 1;
  const selected = bars.getSelectedChordEvent();
  assert.equal(selected.chord, "G");
  selected.chord = "D";
  assert.equal(state.chart.bars[0].chord_events[1].chord, "D");
  bars.syncBarChordSummary(state.chart.bars[0]);
  assert.equal(state.chart.bars[0].chord, "C");
  assert.equal(state.chart.bars[0].chord_events[1].start, 1);
  bars.selectBar(0, true, 1);
  assert.equal(state.selectedChordEventIndex, 1);
  assert.equal(bars.context.elements.audioPlayer.currentTime, .5);
  assert.equal(updated, 3);
});

test("malformed stored events fall back to an editable legacy summary", () => {
  const bar = { start: 0, chord: "Am", chord_events: [{ start: 0, end: .5, chord: "C" }, { start: .25, end: 2, chord: "G" }] };
  const state = { chart: { duration: 2, bars: [bar] }, selectedIndex: 0 };
  const bars = loadScript("src/renderer/bars.js", ["selectedChordTarget"], {
    state, barChordEvents: events.barChordEvents, activeChordEvent: events.activeChordEvent, summarizeChordEvents: events.summarizeChordEvents,
    hasChart: () => true
  });
  const target = bars.selectedChordTarget();
  target.chord = "D";
  assert.equal(bar.chord, "D");
  assert.equal(bar.chord_events[0].chord, "C");
});

test("playback stays on the containing event just before a bar boundary", () => {
  const state = { chart: { duration: 4, bars: [
    { start: 0, chord: "C", chord_events: [{ start: 0, end: 2, chord: "C" }] },
    { start: 2, chord: "G", chord_events: [{ start: 2, end: 4, chord: "G" }] }
  ] }, selectedIndex: 0, activeIndex: 0, activeChordEventIndex: -1, audioPreview: { tempoRate: 1 } };
  const bars = loadScript("src/renderer/bars.js", ["updateActiveBarFromPlayback", "findActiveBarIndex"], {
    state, barChordEvents: events.barChordEvents, activeChordEvent: events.activeChordEvent,
    chordEventsForBar: (index) => events.barChordEvents(state.chart.bars[index], state.chart.bars[index + 1]?.start ?? state.chart.duration),
    hasChart: () => true, elements: { audioPlayer: { currentTime: 1.99, duration: 4 } },
    updateRowState() {}, syncStemTimes() {}
  });
  assert.equal(bars.findActiveBarIndex(1.99), 1); // Keep the existing anticipation helper stable.
  bars.updateActiveBarFromPlayback();
  assert.equal(state.activeIndex, 0);
  assert.equal(state.activeChordEventIndex, 0);
  bars.context.elements.audioPlayer.currentTime = 2;
  bars.updateActiveBarFromPlayback();
  assert.equal(state.activeIndex, 1);
  assert.equal(state.activeChordEventIndex, 0);
});

test("rounded final event endpoint keeps detected subdivisions editable without rewriting them",()=>{
  const bar={start:0,chord:'C',chord_events:[{start:0,end:1,chord:'C'},{start:1,end:2.001,chord:'G'}]};
  const chart={duration:2.00065,bars:[bar]};
  assert.deepEqual(plain(events.barChordEvents(bar,chart.duration)),bar.chord_events);
  const api=loadScript("src/renderer/bars.js",["getSelectedChordEvent","selectedChordTarget"],{state:{chart,selectedIndex:0,selectedChordEventIndex:1},hasChart:()=>true,barChordEvents:events.barChordEvents});
  assert.equal(api.selectedChordTarget(),bar.chord_events[1]);
  assert.deepEqual(plain(events.barChordEvents({...bar,chord_events:[{start:0,end:1,chord:'C'},{start:1,end:2.002,chord:'G'}]},chart.duration)).map(x=>x.chord),['C']);
});

test("playback shows no pre-grid bar and follows precise pickup and irregular beat anchors",()=>{
  const state={chart:{duration:6, time_signature:'4/4',beat_times:[.30,1.02,1.70,2.40,2.83,3.61,4.60],
    bars:[{start:.30,pickup_beats:3,chord:'C',chord_events:[{start:.30,end:1.70,chord:'C'},{start:1.70,end:2.40,chord:'G'}]},
          {start:2.40,chord:'D',chord_events:[{start:2.40,end:3.61,chord:'D'},{start:3.61,end:6,chord:'Em'}]}]},
    selectedIndex:0,activeIndex:-1,activeChordEventIndex:-1,audioPreview:{tempoRate:.5}};
  const elements={audioPlayer:{currentTime:.2,duration:12,paused:false},timelineTransportInfo:{classList:{toggle(){}}},timelinePlayState:{},timelineTimeText:{},timelineBarText:{},timelineBeatText:{},timelineChordText:{}};
  const layout=loadScript("src/renderer/chart-layout.js",["chordBeatLayout"]);
  const api=loadScript("src/renderer/bars.js",["updateActiveBarFromPlayback","findActiveBarIndex","beatNumberAtTime","barEndTime","beatsPerBar","chordEventsForBar"],
    {state,elements,hasChart:()=>true,barChordEvents:events.barChordEvents,activeChordEvent:events.activeChordEvent,chordBeatLayout:layout.chordBeatLayout,updateRowState(){}});
  api.updateActiveBarFromPlayback();
  assert.equal(state.activeIndex,-1);
  assert.equal(state.activeBeatNumber,0);
  elements.audioPlayer.currentTime=3.40;
  api.updateActiveBarFromPlayback();
  assert.equal(state.activeIndex,0);assert.equal(state.activeChordEventIndex,1);assert.equal(state.activeBeatNumber,3);
  assert.equal(api.beatNumberAtTime(1,2.82),1);
  assert.equal(api.beatNumberAtTime(1,2.83),2);
  assert.equal(api.beatNumberAtTime(1,3.60),2);
  assert.equal(api.beatNumberAtTime(1,3.61),3);
  // Transport must use the same strict source-time lookup, not the anticipated bar or dominant summary chord.
  const strict=loadScript("src/renderer/bars.js",["findPlaybackBarIndex","playbackBarEndTime"],{state,elements,hasChart:()=>true});
  const shell=loadScript("src/renderer/shell.js",["updateTimelineTransportInfo"],{
    state,elements,hasChart:()=>true,getChartDuration:()=>6,findPlaybackBarIndex:strict.findPlaybackBarIndex,playbackBarEndTime:strict.playbackBarEndTime,
    findActiveBarIndex:api.findActiveBarIndex,barEndTime:api.barEndTime,beatsPerBar:api.beatsPerBar,
    beatNumberAtTime:api.beatNumberAtTime,chordBeatLayout:layout.chordBeatLayout,chordEventsForBar:api.chordEventsForBar,
    activeChordEvent:events.activeChordEvent,displayChordSymbol:x=>x,barChordText:b=>b.chord
  });
  shell.updateTimelineTransportInfo();
  assert.equal(elements.timelineChordText.textContent,"G");assert.equal(elements.timelineBeatText.textContent,"3 / 3");
  assert.equal(elements.timelineTimeText.textContent,"00:01.70 / 00:06.00");
  elements.audioPlayer.currentTime=7.22;shell.updateTimelineTransportInfo();
  assert.equal(elements.timelineChordText.textContent,"Em");assert.equal(elements.timelineBeatText.textContent,"3 / 4");
  elements.audioPlayer.currentTime=.2;shell.updateTimelineTransportInfo();
  assert.equal(elements.timelineBarText.textContent,"-");assert.equal(elements.timelineChordText.textContent,"-");
});

// A valid rounded-down final chord still covers the sub-millisecond source tail for playback only.
test("rounded-down terminal chord remains active on the source clock without changing stored boundaries",()=>{
 const bar={start:0,chord:"C",chord_events:[{start:0,end:1,chord:"C"},{start:1,end:2,chord:"G"}]};
 const display=events.barChordEvents(bar,2.0004);
 assert.equal(events.activeChordEvent(display,2.0002,2.0004),1);
 assert.equal(events.activeChordEvent(display,2.0004,2.0004),-1);
 assert.equal(events.activeChordEvent(display,2.0002),-1); // no terminal allowance for an internal bar
 const roundedUp=events.barChordEvents({...bar,chord_events:[{start:0,end:1,chord:"C"},{start:1,end:2.001,chord:"G"}]},2.00065);
 assert.equal(events.activeChordEvent(roundedUp,2.00065,2.00065),-1);
 assert.equal(events.activeChordEvent(display,2.002,2.004),-1); // not a valid millisecond rounding tail
 assert.deepEqual(plain(display),bar.chord_events);
});

test("rounded final source duration extends only the terminal playback clock",()=>{
 const chart={duration:2.0,bars:[{start:0,chord:"C"},{start:1,chord:"G",chord_events:[{start:1,end:2,chord:"G"}]}],time_signature:"4/4"};
 const audioPlayer={currentTime:2.0002,duration:2.0004};
 const api=loadScript("src/renderer/bars.js",["findPlaybackBarIndex","beatNumberAtTime"],{state:{chart},elements:{audioPlayer},hasChart:()=>true,barChordEvents:events.barChordEvents});
 assert.equal(api.findPlaybackBarIndex(.9999),0);
 assert.equal(api.findPlaybackBarIndex(1),1);
 assert.equal(api.findPlaybackBarIndex(2.0002),1);
 assert.equal(api.beatNumberAtTime(1,2.0002),4);
 assert.equal(api.findPlaybackBarIndex(2.0004),-1);
 audioPlayer.duration=2.004; // source/analysis mismatch, not millisecond rounding
 assert.equal(api.findPlaybackBarIndex(2.0002),-1);
});

test("only the final bar accepts a rounded endpoint and playback does not copy or edit evidence", () => {
  const makeBar = start => ({start, chord:"C", chord_events:[
    {start, end:start + 1, chord:"C"}, {start:start + 1, end:start + 2, chord:"G", evidence:{detail:[1]}}
  ]});
  const first = makeBar(0), last = makeBar(2.0004);
  last.chord_events[1].end = 4;
  const state = {chart:{bars:[first, last], duration:4.0004}};
  const api = loadScript("src/renderer/bars.js", ["chordEventsForBar", "validStoredChordEvents"],
    {state, hasChart:() => true, barChordEvents:events.barChordEvents});
  assert.equal(api.chordEventsForBar(0).length, 1);
  assert.equal(api.validStoredChordEvents(first, 0), false);
  assert.equal(api.validStoredChordEvents(last, 1), true);
  assert.equal(api.chordEventsForBar(1, {readOnly:true}), last.chord_events);
  api.chordEventsForBar(1)[1].evidence.detail.push(2);
  assert.deepEqual(last.chord_events[1].evidence.detail, [1]);
});
