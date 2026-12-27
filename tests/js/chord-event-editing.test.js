const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript, plain } = require("./helpers/load-script");
const helpers = loadScript("src/renderer/chord-events.js", ["barChordEvents", "summarizeChordEvents", "splitChordEvent", "mergeChordEvents", "splitEventsAtBoundary", "shiftChordEventTimes", "retimeChordEvents"]);

const review = loadScript("src/renderer/transcription-review.js", ["transcriptionBasis", "transcriptionRawEvents", "effectiveTranscriptionEvents", "setTranscriptionCorrection", "transcriptionReviewStatus", "captureDetectedChords", "resetTranscriptionCorrection"]);

function environment(bars, selectedIndex = 0) {
  const state = { chart: { duration: 4, bars }, selectedIndex, activeIndex: selectedIndex, selectedChordEventIndex: 0 };
  const endTime = (index) => Number(state.chart.bars[index + 1]?.start ?? state.chart.duration);
  const env = loadScript("src/renderer/actions.js", ["splitSelectedChordEvent", "mergeSelectedChordEvents", "splitBar", "mergeBar", "addBar", "duplicateBar", "deleteBar"], {
    ...helpers, ...review, state, cloneBar: (bar) => JSON.parse(JSON.stringify(bar)), getSelectedBar: () => state.chart.bars[state.selectedIndex],
    hasChart: () => state.chart.bars.length > 0, secondsPerBar: () => 2,
    barEndTime: endTime,
    renumberBars() {}, renderBars() {}, syncMetaToState() {},
    syncBarChordSummary(bar) {
      const index = state.chart.bars.indexOf(bar); const event = helpers.summarizeChordEvents(helpers.barChordEvents(bar, endTime(index)));
      if (event) bar.chord = event.chord;
    }
  });
  return { ...env, state };
}

test("chord split and merge keep bar numbering, left correction, evidence history, and alternatives", () => {
  const env = environment([{ number: 1, start: 0, chord: "C", chord_events: [{ start: 0, end: 2, chord: "C", evidence: { id: 1 }, alternatives: [{ chord: "Am", score: .4 }] }] }]);
  env.state.chart.duration = 2;
  env.splitSelectedChordEvent();
  assert.deepEqual(plain(env.state.chart.bars[0].chord_events.map((event) => [event.start, event.end])), [[0, 1], [1, 2]]);
  env.state.chart.bars[0].chord_events[0].chord = "Dm";
  env.mergeSelectedChordEvents();
  const merged = env.state.chart.bars[0].chord_events[0];
  assert.deepEqual([merged.start, merged.end, merged.chord], [0, 2, "Dm"]);
  assert.equal(merged.evidence_stale, true);
  assert.equal(merged.evidence_history.length, 2);
  assert.equal(merged.alternatives[0].chord, "Am");
});

test("musical bar split clips crossing events and measure merge retains ordered events, lyrics, and repeats", () => {
  const env = environment([
    { number: 1, start: 0, chord: "C", lyrics: "first", repeat_start: true, chord_events: [{ start: 0, end: 2, chord: "C", evidence: { id: 1 } }] },
    { number: 2, start: 2, chord: "G", lyrics: "second", repeat_end: 2, chord_events: [{ start: 2, end: 4, chord: "G", evidence: { id: 2 } }] }
  ]);
  env.splitBar();
  assert.deepEqual(plain(env.state.chart.bars.slice(0, 2).map((bar) => [bar.start, bar.chord_events[0].start, bar.chord_events[0].end])), [[0, 0, 1], [1, 1, 2]]);
  env.state.selectedIndex = 1;
  env.mergeBar();
  const merged = env.state.chart.bars[1];
  assert.deepEqual(plain(merged.chord_events.map((event) => [event.start, event.end, event.chord])), [[1, 2, "C"], [2, 4, "G"]]);
  assert.equal(merged.lyrics, "second");
  assert.equal(merged.repeat_start, false);
  assert.equal(env.state.chart.bars[0].repeat_start, true);
  assert.equal(merged.repeat_end, 2);
});

test("duplicate splits an available interval without overlapping the following bar", () => {
  const env = environment([
    { number: 1, start: 0, chord: "C", chord_events: [
      { start: 0, end: .8, chord: "C", evidence: { pitches: ["C"] } },
      { start: .8, end: 2, chord: "G", evidence: { pitches: ["G"] } }
    ] },
    { number: 2, start: 2, chord: "Dm", chord_events: [{ start: 2, end: 4, chord: "Dm" }] },
    { number: 3, start: 4, chord: "F", chord_events: [{ start: 4, end: 6, chord: "F" }] }
  ]);
  env.duplicateBar();
  const duplicate = env.state.chart.bars[1];
  assert.deepEqual(plain(env.state.chart.bars.slice(0, 3).map((bar, index) => helpers.barChordEvents(bar, env.state.chart.bars[index + 1]?.start ?? 6).map((event) => [event.start, event.end, event.chord]))), [
    [[0, .8, "C"], [.8, 1, "G"]], [[1, 1.4, "C"], [1.4, 2, "G"]], [[2, 4, "Dm"]]
  ]);
  assert.equal(env.state.chart.bars[0].chord, "C");
  assert.equal(duplicate.chord, "G");
  assert.ok(duplicate.chord_events.every((event) => event.evidence_stale));
  duplicate.chord_events[0].chord = "Am";
  assert.equal(env.state.chart.bars[0].chord_events[0].chord, "C");
});

test("addBar shares the same non-overlapping midpoint split and summary update", () => {
  const env = environment([
    { number: 1, start: 0, chord: "G", chord_events: [
      { start: 0, end: .8, chord: "C" }, { start: .8, end: 2, chord: "G" }
    ] },
    { number: 2, start: 2, chord: "Dm", chord_events: [{ start: 2, end: 4, chord: "Dm" }] },
    { number: 3, start: 4, chord: "F", chord_events: [{ start: 4, end: 6, chord: "F" }] }
  ]);
  env.addBar();
  assert.deepEqual(plain(env.state.chart.bars.slice(0, 3).map((bar, index) => helpers.barChordEvents(bar, env.state.chart.bars[index + 1]?.start ?? 6).map((event) => [event.start, event.end, event.chord]))), [
    [[0, .8, "C"], [.8, 1, "G"]], [[1, 1.4, "C"], [1.4, 2, "G"]], [[2, 4, "Dm"]]
  ]);
  assert.equal(env.state.chart.bars[0].chord, "C");
});

test("deleting a middle bar extends the previous event to the next original boundary", () => {
  const env = environment([
    { number: 1, start: 0, chord: "C", chord_events: [
      { start: 0, end: .8, chord: "C", evidence: { pitches: ["C"] } },
      { start: .8, end: 2, chord: "G", evidence: { pitches: ["G"] } }
    ] },
    { number: 2, start: 2, chord: "Dm", chord_events: [{ start: 2, end: 4, chord: "Dm" }] },
    { number: 3, start: 4, chord: "F", chord_events: [{ start: 4, end: 6, chord: "F" }] }
  ]);
  env.state.selectedIndex = 1;
  env.deleteBar();
  assert.deepEqual(plain(env.state.chart.bars[0].chord_events.map((event) => [event.start, event.end, event.chord])), [[0, .8, "C"], [.8, 4, "G"]]);
  assert.equal(env.state.chart.bars[0].chord_events[0].evidence.pitches[0], "C");
  assert.equal(env.state.chart.bars[0].chord_events[1].evidence_stale, true);
  assert.equal(env.state.chart.bars[1].start, 4);
});

test("selected chord edits affect one stored event and leave analysis evidence intact", () => {
  const bar = { start: 0, chord: "G", notes: "bar note", chord_events: [
    { start: 0, end: .5, chord: "C", evidence: { detected_notes: [{ note: "C" }] }, alternatives: [{ chord: "Am" }] },
    { start: .5, end: 2, chord: "G", evidence: { detected_notes: [{ note: "G" }] }, alternatives: [{ chord: "D" }] }
  ] };
  const state = { chart: { duration: 2, bars: [bar] }, selectedIndex: 0, selectedChordEventIndex: 1 };
  const editor = loadScript("src/renderer/bars.js", ["applySelectedChordCorrection"], {
    ...helpers, state, hasChart: () => true, getSelectedBar: () => bar,
    barChordEvents: helpers.barChordEvents, activeChordEvent: helpers.activeChordEvent, summarizeChordEvents: helpers.summarizeChordEvents,
    barEndTime: () => 2
  });
  editor.applySelectedChordCorrection("chord", "Dm");
  editor.applySelectedChordCorrection("notes", "event note");
  assert.deepEqual(plain(bar.chord_events.map((event) => event.chord)), ["C", "Dm"]);
  assert.equal(bar.chord, "Dm");
  assert.equal(bar.chord_events[1].notes, "event note");
  assert.equal(bar.notes, "bar note");
  assert.deepEqual(plain(bar.chord_events[1].evidence), { detected_notes: [{ note: "G" }] });
});

test("accepting a timeline alternative uses the manual correction path and keeps the old estimate", () => {
  const node = () => ({
    children: [], listeners: {}, style: {},
    set innerHTML(_) { this.children = []; },
    classList: {add() {}, remove() {}},
    append(...children){ this.children.push(...children); },
    appendChild(child){ this.children.push(child); },
    addEventListener(name, callback){ this.listeners[name] = callback; },
  });
  const host=node(), base={start:0,end:2,chord:"C",confidence:.91,chord_confidence:.87,
    alternatives:[{chord:"Am",score:.54}],evidence:{detected_notes:[{note:"E"}]}};
  const second={start:2,end:4,chord:"G",confidence:.82,chord_confidence:.8};
  const bar={number:1,start:0,chord:"C",chord_events:[base,second],confidence:.91,chord_confidence:.87};
  const clock=[base.start,base.end,second.start,second.end];
  const state={chart:{duration:4,bars:[bar]},selectedIndex:0,selectedChordEventIndex:0};
  const env=loadScript("src/renderer/bars.js",["showChordSuggestion"],{
    ...helpers,state,barEndTime:()=>4,hasChart:()=>true,getSelectedBar:()=>bar,renderBars(){},
    elements:{chordSuggestion:host},
    document:{createElement:node},window:{innerWidth:600,innerHeight:600},
    displayChordSymbol:x=>x,formatChordScore:x=>Number.isFinite(x)?x.toFixed(2):"-",
    captureDetectedChords(row){
      row.savedOriginal=JSON.parse(JSON.stringify(row.chord_events));
    }
  });
  env.context.chordEvidenceText=()=>"";
  env.context.renderBars=()=>{};
  env.context.createPianoEvidence=node;
  env.showChordSuggestion(0,{getBoundingClientRect:()=>({left:50,bottom:100})});
  const pick=host.children.filter(el=>el.className?.startsWith("suggestion-option"))[1];
  assert.ok(pick);
  pick.listeners.click({stopPropagation(){}});
  assert.equal(base.chord,"Am");
  assert.equal(base.manual,true);
  assert.equal(base.evidence_stale,true);
  assert.equal(base.chord_confidence,undefined);
  assert.equal(base.confidence,undefined);
  assert.deepEqual(plain(base.evidence),{detected_notes:[{note:"E"}]});
  assert.deepEqual([base.start,base.end,second.start,second.end],clock);
  assert.equal(second.chord,"G");
  assert.equal(bar.savedOriginal[0].chord,"C");
  assert.equal(bar.savedOriginal[0].chord_confidence,.87);
});

const bassBars=()=>[
  {start:0,chord:"C",chord_events:[{start:0,end:2,chord:"C"}],bass_events:[
    {start:.2,end:.7,midi:40,attack_start:.2,confidence:.8},
    {start:.8,end:1.3,midi:43,attack_start:.8,confidence:.9},
    {start:1.5,end:1.9,midi:45,attack_start:1.5,confidence:.7}
  ]},
  {start:2,chord:"F",chord_events:[{start:2,end:4,chord:"F"}],bass_events:[
    {start:2.1,end:2.5,midi:48,attack_start:2.1,confidence:.7}
  ]}
];
for(const action of ["splitBar","addBar","duplicateBar"])test(action+" keeps measured bass notes at source time, partitioning the crossing note",()=>{
  const e=environment(bassBars());
  e[action]();
  const [a,b,c]=e.state.chart.bars;
  assert.deepEqual(plain(a.bass_events.map(n=>[n.start,n.end,n.midi,n.attack_start])),[[.2,.7,40,.2],[.8,1,43,.8]]);
  assert.deepEqual(plain(b.bass_events.map(n=>[n.start,n.end,n.midi,n.attack_start])),[[1,1.3,43,.8],[1.5,1.9,45,1.5]]);
  assert.deepEqual(plain(c.bass_events),bassBars()[1].bass_events);
});
test("merging bars retains measured bass from both original source intervals",()=>{
  const e=environment(bassBars());e.mergeBar();
  assert.deepEqual(plain(e.state.chart.bars[0].bass_events),bassBars().flatMap(b=>b.bass_events));
});
test("removing an internal bar boundary preserves measured bass in the enlarged preceding bar",()=>{
  const e=environment(bassBars(),1);e.deleteBar();
  assert.deepEqual(plain(e.state.chart.bars[0].bass_events),bassBars().flatMap(b=>b.bass_events));
});
test("splitting and remerging manually reviewed bass preserves the corrections but requires reverification",()=>{
  const e=environment(bassBars());
  const chart=e.state.chart,bar=chart.bars[0];
  review.setTranscriptionCorrection(chart,bar,2,"bass",[{start:.2,end:.7,midi:41},{start:.8,end:1.3,midi:43},{start:1.5,end:1.9,midi:46}]);
  e.splitBar();
  const [a,b]=chart.bars;
  assert.deepEqual(plain(review.effectiveTranscriptionEvents(chart,a,1,"bass").map(n=>[n.start,n.end,n.midi])),[[.2,.7,41],[.8,1,43]]);
  assert.deepEqual(plain(review.effectiveTranscriptionEvents(chart,b,2,"bass").map(n=>[n.start,n.end,n.midi])),[[1,1.3,43],[1.5,1.9,46]]);
  assert.equal(review.transcriptionReviewStatus(chart,a,1,"bass"),"Unverified");
  e.mergeBar();
  assert.deepEqual(plain(review.effectiveTranscriptionEvents(chart,chart.bars[0],2,"bass").map(n=>[n.start,n.end,n.midi])),[[.2,.7,41],[.8,1,43],[1,1.3,43],[1.5,1.9,46]]);
});
test("merging an edited drum or melody bar retains corrections from both original intervals",()=>{
  const e=environment(bassBars()),chart=e.state.chart;
  chart.drums={ok:true,events:[{time:.5,instrument:"kick"},{time:2.5,instrument:"snare"}]};
  chart.melody={ok:true,events:[{start:.3,end:.6,midi:60},{start:2.3,end:2.6,midi:62}]};
  review.setTranscriptionCorrection(chart,chart.bars[1],4,"drums",[{time:2.5,instrument:"tom"}]);
  review.setTranscriptionCorrection(chart,chart.bars[0],2,"melody",[{start:.3,end:.6,midi:61}]);
  e.mergeBar();
  const bar=chart.bars[0];
  assert.deepEqual(plain(review.effectiveTranscriptionEvents(chart,bar,4,"drums").map(n=>[n.time,n.instrument])),[[.5,"kick"],[2.5,"tom"]]);
  assert.deepEqual(plain(review.effectiveTranscriptionEvents(chart,bar,4,"melody").map(n=>[n.start,n.end,n.midi])),[[.3,.6,61],[2.3,2.6,62]]);
});

test("a stale manual correction cannot be lost through a structural bar edit",()=>{
  const e=environment(bassBars()),chart=e.state.chart,bar=chart.bars[0];
  review.setTranscriptionCorrection(chart,bar,2,"bass",[{start:.2,end:.7,midi:41}]);
  bar.bass_events[0].midi=42;
  const before=JSON.stringify(chart.bars);
  e.splitBar(); assert.equal(JSON.stringify(chart.bars),before);
  e.mergeBar(); assert.equal(JSON.stringify(chart.bars),before);
});
for(const action of ['addBar','duplicateBar','splitBar'])test(action+' keeps repeat boundaries at the two original times',()=>{
 const env=environment([{start:0,chord:'C',repeat_start:true,repeat_end:4},{start:2,chord:'G'}]);
 env[action]();
 assert.deepEqual(plain(env.state.chart.bars.slice(0,2).map(b=>[b.start,Boolean(b.repeat_start),Number(b.repeat_end)||0])),[[0,true,0],[1,false,4]]);
});
test('merging across an internal repeat boundary refuses to relocate it',()=>{
 for(const [left,right] of [[{repeat_end:2},{}],[{},{repeat_start:true}]]){
  const env=environment([{start:0,chord:'C',...left},{start:2,chord:'G',...right}]);
  const before=JSON.stringify(env.state.chart);env.mergeBar();assert.equal(JSON.stringify(env.state.chart),before);
 }
});
test('deleting a bar cannot silently remove an enclosing or internal repeat boundary',()=>{
 const env=environment([{start:0,chord:'C',repeat_start:true},{start:2,chord:'G',repeat_end:2}],0);
 const before=JSON.stringify(env.state.chart);env.deleteBar();assert.equal(JSON.stringify(env.state.chart),before);
});
test('legacy split and merge create valid chord events, not fake slash or concatenated symbols',()=>{
 const env=environment([{start:0,chord:'C/E'},{start:2,chord:'G'}]);
 env.splitBar();
 assert.deepEqual(plain(env.state.chart.bars.slice(0,2).map(b=>b.chord)),['C/E','C/E']);
 env.state.selectedIndex=1;env.mergeBar();
 assert.deepEqual(plain(env.state.chart.bars[1].chord_events.map(e=>[e.start,e.end,e.chord])),[[1,2,'C/E'],[2,4,'G']]);
});

test('an existing chart with no selected bar cannot append an unsorted bar at zero',()=>{
 const env=environment([{start:0,number:1,chord:'C'},{start:2,number:2,chord:'G'}],-1);
 const before=JSON.stringify(env.state.chart);
 env.addBar();
 assert.equal(JSON.stringify(env.state.chart),before);
});
test('empty chart can create a first valid bar, while invalid selected event timing cannot crash split',()=>{
 const empty=environment([],-1);
 empty.addBar();
 assert.equal(empty.state.chart.bars.length,1);assert.equal(empty.state.chart.bars[0].start,0);
 const invalid=environment([{start:4,chord:'C'}]);invalid.state.chart.duration=4;
 const before=JSON.stringify(invalid.state.chart);
 assert.doesNotThrow(()=>invalid.splitSelectedChordEvent());
 assert.equal(JSON.stringify(invalid.state.chart),before);
 for(const action of ['addBar','duplicateBar','splitBar']){invalid[action]();assert.equal(JSON.stringify(invalid.state.chart),before,action);}
});
test('merging from the final chord event is a no-op rather than modifying its predecessor',()=>{
 const env=environment([{start:0,chord:'C',chord_events:[{start:0,end:2,chord:'C'},{start:2,end:4,chord:'F'}]}]);
 env.state.selectedChordEventIndex=1;
 const before=JSON.stringify(env.state.chart);
 env.mergeSelectedChordEvents();
 assert.equal(JSON.stringify(env.state.chart),before);
});

test('split and merge chord buttons retain original detector events for Reset',()=>{
 for(const action of ['splitSelectedChordEvent','mergeSelectedChordEvents']){
  const original=[{start:0,end:2,chord:'C',confidence:.9},{start:2,end:4,chord:'G',confidence:.7}];
  const env=environment([{start:0,chord:'C',chord_events:plain(original)}]);
  env[action]();
  const bar=env.state.chart.bars[0];
  assert.deepEqual(plain(bar.transcription_review.chords.detected),original);
  review.resetTranscriptionCorrection(env.state.chart,bar,4,'chords');
  assert.deepEqual(plain(bar.chord_events),original);
 }
});

test("splitting an imported unsplit bass owner preserves its tail outside the two resulting bars",()=>{
 const bars=bassBars();bars[0].bass_events[2].end=2.4;bars[1].bass_events=[];
 const env=environment(bars);env.splitBar();
 const all=env.state.chart.bars.flatMap(b=>b.bass_events||[]);
 assert.equal(all.filter(n=>n.midi===45).at(-1).end,2.4);
 assert.equal(review.effectiveTranscriptionEvents(env.state.chart,env.state.chart.bars[2],4,"bass")[0].end,2.4);
});

test('applying an unchanged chord does not discard confidence or detector evidence',()=>{
 const bar={start:0,chord:'Cmaj7',confidence:.84,chord_events:[{start:0,end:2,chord:'Cmaj7',confidence:.84,evidence:{source:'full_mix'}}]};
 const state={chart:{duration:2,bars:[bar]},selectedIndex:0,selectedChordEventIndex:0};
 let captures=0;
 const editor=loadScript('src/renderer/bars.js',['applySelectedChordCorrection'],{
  ...helpers,state,hasChart:()=>true,getSelectedBar:()=>bar,captureDetectedChords(){captures++;}});
 const original=JSON.stringify(bar);
 editor.applySelectedChordCorrection('chord',' Cmaj7 ');
 assert.equal(JSON.stringify(bar),original);assert.equal(captures,0);
});
