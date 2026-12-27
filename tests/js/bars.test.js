const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript, plain } = require("./helpers/load-script");

test("only the media fallback for the last bar converts preview to source seconds", () => {
  const chart = {bars: [{start: 0}, {start: 2}]};
  const b = load(chart, {audioPlayer: {duration: 5}});
  b.context.state.audioPreview = {tempoRate: 1.5};
  assert.equal(b.barEndTime(0), 2);
  assert.equal(b.barEndTime(1), 7.5);
  chart.duration = 7;
  assert.equal(b.barEndTime(1), 7);
});

function load(chart = null, elements = {}) {
  const state = { chart, selectedIndex: -1, activeIndex: -1 };
  return loadScript("src/renderer/bars.js", [
    "findActiveBarIndex", "chartRows", "barChordText", "highestConfidenceChordChoice", "displayChordSymbol",
    "barLyricText", "lyricEntries", "lyricSummaryText", "lyricReferenceLinesForBar",
    "barRepeatText", "irealChordParts", "barEndTime", "beatsPerBar", "beatTimes",
    "evidenceRangeText", "detectedNotesText", "normalizePitchName", "pitchIndex",
    "chordToneSet", "chordSymbolParts", "detectedStrengthMap", "chordEvidenceText", "suggestionItemsForBar", "renderDetailChordSymbol"
  ], {
    state,
    elements,
    document: { createElement: () => ({}) },
    hasChart: () => Boolean(state.chart?.bars?.length),
    secondsPerBar: () => 2,
    getChartDuration: () => Number(state.chart?.duration) || 0,
    formatSeconds: (value) => String(Math.round(Number(value) * 100) / 100),
    formatConfidence: (value) => `${Math.round(Number(value) * 100)}%`,
    formatChordScore: (value) => value == null ? "-" : Number(value).toFixed(2),
    confidenceClass: () => "confidence",
    PITCH_NAMES: ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"],
    ENHARMONIC_TO_PITCH: { DB: "C#", "D#": "Eb", GB: "F#", "G#": "Ab", "A#": "Bb" },
    WHITE_KEYS: ["C", "D", "E", "F", "G", "A", "B"],
    BLACK_KEYS: [], PIANO_OCTAVES: []
  });
}

const chart = {
  duration: 8,
  tempo: 120,
  time_signature: "4/4",
  bars: [
    { number: 1, start: 0, section: "Verse", chord: "C", confidence: 0.6, lyrics: " one " },
    { number: 2, start: 2, section: "Verse", chord: "Am", confidence: 0.5, lyrics: "two" },
    { number: 3, start: 4, section: "Chorus", chord: "F", confidence: 0.7, lyrics: "" },
    { number: 4, start: 6, section: "Chorus", chord: "G", confidence: 0.8, lyrics: "four" }
  ]
};

test("stabilized chart labels retain the chosen contextual chord", () => {
  const b = load({ analysis_engine: { options: { simplify_chords: false } } });
  assert.equal(b.barChordText({ chord: 'Fmaj9', confidence: .6, alternatives: [{ chord: 'Dm11', score: .95 }], debug: { stability: 'sustained' } }), 'Fmaj9');
});

test("extended chord labels preserve the stored chord and full keyboard tones", () => {
  const b = load();
  assert.equal(b.displayChordSymbol("Abmaj9/C", true), "Abmaj7/C");
  assert.equal(b.displayChordSymbol("Abmaj9/C", false), "Abmaj9/C");
  assert.equal(b.displayChordSymbol("Cm11", true), "Cm7");
  assert.equal(b.displayChordSymbol("Eb7#9", true), "Eb7#9");
  assert.equal(b.displayChordSymbol("B9sus4", true), "B7sus4");
  assert.deepEqual(plain(b.chordSymbolParts("D♭7♯5/G♭")), {root:"D♭",quality:"7♯5",bass:"G♭"});
  assert.deepEqual([...b.chordToneSet("B7sus4")], ["B", "E", "F#", "A"]);
  assert.deepEqual([...b.chordToneSet("B9sus4")], ["B", "E", "F#", "A", "C#"]);
  assert.deepEqual([...b.chordToneSet("B9(sus4)")], ["B", "E", "F#", "A", "C#"]);
  assert.deepEqual([...b.chordToneSet("Db/Eb")], ["C#", "F", "Ab", "Eb"]);
  assert.deepEqual([...b.chordToneSet("Eb7#9")], ["Eb", "G", "Bb", "C#", "F#"]);
  assert.deepEqual([...b.chordToneSet("Eb7(#9)")], ["Eb", "G", "Bb", "C#", "F#"]);
  assert.equal(b.displayChordSymbol("CM9", true), "Cmaj7");
  assert.deepEqual([...b.chordToneSet("CM9")], ["C", "E", "G", "B", "D"]);
  assert.deepEqual([...b.chordToneSet("CM13")], ["C", "E", "G", "B", "D", "A"]);
  assert.deepEqual([...b.chordToneSet("Abmaj9/C")], ["Ab", "C", "Eb", "G", "Bb"]);
  assert.deepEqual([...b.chordToneSet("Cm9")], ["C", "Eb", "G", "Bb", "D"]);
  assert.deepEqual([...b.chordToneSet("Cadd9")], ["C", "E", "G", "D"]);
  const bar = { chord: "Abmaj9" };
  assert.equal(b.barChordText(bar), "Abmaj7");
  assert.equal(bar.chord, "Abmaj9");
});

test("active bar lookup handles boundaries, tolerance, and empty charts", () => {
  const b = load(structuredClone(chart));
  assert.equal(b.findActiveBarIndex(-1), 0);
  assert.equal(b.findActiveBarIndex(0), 0);
  assert.equal(b.findActiveBarIndex(1.98), 1);
  assert.equal(b.findActiveBarIndex(7), 3);
  assert.equal(load(null).findActiveBarIndex(2), -1);
});

test("chart rows split on capacity and section changes", () => {
  const b = load(structuredClone(chart));
  assert.deepEqual(plain(b.chartRows(4)).map((row) => row.map((item) => item.index)), [[0, 1], [2, 3]]);
  assert.deepEqual(plain(b.chartRows(1)).map((row) => row.map((item) => item.index)), [[0], [1], [2], [3]]);
});

test('chart rows retain adjacent same-name section occurrences',()=>{
  const c=structuredClone(chart);c.bars.forEach((bar,index)=>{bar.section='Verse';bar.section_id=index<2?'v1':'v2';});
  assert.deepEqual(plain(load(c).chartRows(4)).map(row=>row.map(item=>item.index)),[[0,1],[2,3]]);
});

test("highest confidence chord chooses alternatives and falls back cleanly", () => {
  const b = load();
  const bar = { chord: " C ", confidence: 0.3, alternatives: [{ chord: "Am", score: 0.7 }, { chord: "", score: 1 }] };
  assert.deepEqual(plain(b.highestConfidenceChordChoice(bar)), { chord: "Am", confidence: 0.7 });
  assert.equal(b.barChordText(bar), "Am");
  assert.equal(b.barChordText({ chord: "" }), "N.C.");
  assert.equal(b.highestConfidenceChordChoice({ chord: "C", confidence: "bad" }), null);
});

test("lyric helpers map manual bars and reference lines", () => {
  const manual = structuredClone(chart);
  manual.bars[0].lyrics_source = "manual";
  const b = load(manual);
  assert.equal(b.barLyricText(manual.bars[0]), "one");
  assert.equal(b.lyricEntries().length, 3);
  assert.equal(b.lyricEntries()[0].end, 2);
  assert.equal(b.lyricSummaryText(), "3 bars have manual lyrics");

  const referenced = structuredClone(chart);
  referenced.lyrics = { ok: true, source: "vocals", engine: "whisper", language: "en", language_mode: "detected", lines: [{ start: 1, end: 2.5, text: " hello ", confidence: 0.9 }] };
  const r = load(referenced);
  assert.deepEqual(plain(r.lyricEntries()), [{ start: 1, end: 2.5, text: "hello", confidence: 0.9 }]);
  assert.equal(r.lyricSummaryText(), "1 detected lines from vocals - detected en - whisper");
  assert.equal(r.lyricReferenceLinesForBar(0).length, 1);
  assert.equal(r.lyricReferenceLinesForBar(-1).length, 0);
});

test("repeat and iReal chord parsing cover common qualities", () => {
  const b = load();
  assert.equal(b.barRepeatText({ repeat_start: true, repeat_end: 2 }), "repeat start / 2x");
  assert.equal(b.barRepeatText({}), "");
  assert.deepEqual(plain(b.irealChordParts("Cmaj7/G")), { root: "C", quality: "", extension: "^7", bass: "G" });
  assert.deepEqual(plain(b.irealChordParts("C6/9/E")), { root: "C", quality: "", extension: "6/9", bass: "E" });
  assert.deepEqual(plain(b.irealChordParts("Fmin9")), { root: "F", quality: "-", extension: "9", bass: "" });
  assert.deepEqual(plain(b.irealChordParts("Bdim7")), { root: "B", quality: "o", extension: "7", bass: "" });
  assert.deepEqual(plain(b.irealChordParts("Caug")), { root: "C", quality: "+", extension: "", bass: "" });
  assert.deepEqual(plain(b.irealChordParts("N.C.")), { root: "N.C.", quality: "", extension: "", bass: "" });
});

test("bar timing and beat grids use supplied beats or generated tempo", () => {
  const supplied = structuredClone(chart);
  supplied.beat_times = [0, 0.5, 1, 1.5, 2];
  const a = load(supplied);
  assert.equal(a.barEndTime(0), 2);
  assert.equal(a.barEndTime(3), 8);
  assert.equal(a.beatsPerBar(), 4);
  assert.deepEqual(plain(a.beatTimes()), supplied.beat_times);

  const generated = structuredClone(chart);
  generated.beat_times = [];
  assert.deepEqual(plain(load(generated).beatTimes()), [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 4.5, 5, 5.5, 6, 6.5, 7, 7.5]);
});

test("evidence helpers normalize notes and describe detected strengths", () => {
  const b = load(structuredClone(chart));
  const bar = {
    chord: "Cmaj7/G",
    evidence: { range: [1.234, 2.345], source: "other stem", detected_notes: [{ note: "C", strength: 0.5 }, { note: "G#", strength: 0.25 }] },
    debug: { selection_reasons: ["fits key C"] }
  };
  assert.equal(b.evidenceRangeText(bar, 0), "1.23s to 2.35s");
  assert.equal(b.detectedNotesText(bar), "C 50%, G# 25%");
  assert.equal(b.normalizePitchName("G#4"), "Ab");
  assert.equal(b.pitchIndex("Db"), 1);
  assert.deepEqual([...b.chordToneSet("Cmaj7/G")], ["C", "E", "G", "B"]);
  assert.deepEqual(plain([...b.detectedStrengthMap(bar).entries()]), [["C", 0.5], ["Ab", 0.25]]);
  assert.match(b.chordEvidenceText(bar, 0), /other stem/);
  assert.match(b.chordEvidenceText(bar, 0), /Chord score/);
});

test("suggestion items preserve current-first order and deduplicate chords", () => {
  const b = load();
  const items = b.suggestionItemsForBar({ chord: "C", confidence: 0.4, alternatives: [{ chord: "Am", score: 0.8 }, { chord: "C", score: 0.9 }, { chord: "F", confidence: 0.6 }] });
  assert.deepEqual(plain(items).map((item) => [item.chord, item.score]), [["C", 0.4], ["Am", 0.8], ["F", null]]);
});

test("manual analysis pre-roll is not presented as the first active bar", () => {
  const b=load({duration:16,bars:[{start:11.23,chord:"A"},{start:13.16,chord:"E"}],
    analysis_engine:{options:{analysis_start:11}}});
  assert.equal(b.findActiveBarIndex(0),-1);
  assert.equal(b.findActiveBarIndex(10.995),-1);
  assert.equal(b.findActiveBarIndex(11.2),-1);
  assert.equal(b.findActiveBarIndex(11.23),0);
  assert.equal(b.findActiveBarIndex(13.16),1);
});

test("chord inspector labels the ranking score and omits it when no analysis score exists", () => {
  const badge = {setAttribute(name, value) { this[name] = value; }};
  const b = load(null, {detailChordDisplay:{replaceChildren() {}}, detailChordConfidence:badge});
  b.renderDetailChordSymbol("Gdim7", .82);
  assert.equal(badge.textContent, "Score 0.82");
  assert.match(badge.title, /not a.*probability/i);
  assert.equal(badge.hidden, false);
  b.renderDetailChordSymbol("Gdim7", null);
  assert.equal(badge.hidden, true);
});

test("repeat labels display only valid whole repeat counts", () => {
  const b=load();
  for(const value of [-1, 2.5, "NaN", "0x10", true, [2], Infinity, 0, ""]) {
    assert.equal(b.barRepeatText({repeat_end:value}), "");
  }
  for(const value of [2, "2", " 4 "]) assert.equal(b.barRepeatText({repeat_end:value}), `${Number(value)}x`);
});

test('inspector chord tones agree with exact export formulas for major aliases and Unicode',()=>{
 const {chordToneSet,pitchIndex}=load();
 for(const [symbol,tones] of [
  ['CM',['C','E','G']],['CM6',['C','E','G','A']],['CM6/9',['C','E','G','A','D']],
  ['CMadd9',['C','E','G','D']],['Cø7',['C','Eb','F#','Bb']],['C−7',['C','Eb','G','Bb']],
  ['Cb7',['B','Eb','F#','A']],['E♯m7',['F','Ab','C','Eb']],
  ['CM11',[]],['CM7b5',[]],['C7oops',[]],['C(foo)',[]]
 ]) assert.deepEqual([...chordToneSet(symbol)],tones,symbol);
 assert.equal(pitchIndex('D♭'),1);
});

test('display simplification handles written Unicode roots without rewriting the saved chord',()=>{
 const b=load();
 assert.equal(b.displayChordSymbol('D♭maj9/A♭',true),'D♭maj7/A♭');
 assert.equal(b.displayChordSymbol('F♯9sus4',true),'F♯7sus4');
 assert.equal(b.displayChordSymbol('D♭M7♯11',false),'D♭maj7♯11');
});

test('changing the dominant timed event clears stale summary confidence and evidence',()=>{
 const bar={start:0,chord:'C',confidence:.9,chord_confidence:.8,alternatives:[{chord:'C7'}],debug:{old:true},
   chord_events:[{start:0,end:.5,chord:'C',confidence:.9},{start:.5,end:2,chord:'Dm',manual:true}]};
 const state={chart:{duration:2,bars:[bar]}};
 const e=loadScript('src/renderer/chord-events.js',['barChordEvents','summarizeChordEvents']);
 const {syncBarChordSummary}=loadScript('src/renderer/bars.js',['syncBarChordSummary'],{state,...e,hasChart:()=>true,elements:{}});
 syncBarChordSummary(bar);
 assert.equal(bar.chord,'Dm');
 for(const key of ['confidence','chord_confidence','alternatives','debug'])assert.equal(bar[key],undefined,key);
});

test('keyboard focus on a dense chord measure selects individual timed events without global seeking',()=>{
 const state={chart:{duration:2,bars:[{start:0,chord:'C',chord_events:[{start:0,end:1,chord:'C'},{start:1,end:2,chord:'F'}]}]},selectedIndex:0,selectedChordEventIndex:0};
 const e=loadScript('src/renderer/chord-events.js',['barChordEvents']);const calls=[];
 const api=loadScript('src/renderer/bars.js',['handleMeasureChordKey'],{state,...e,elements:{},hasChart:()=>true});
 api.context.selectBar=(...args)=>calls.push(args);
 const event={key:'ArrowRight',currentTarget:{matches:()=>true},preventDefault(){this.prevented=true;},stopPropagation(){this.stopped=true;}};
 api.handleMeasureChordKey(event,0);
 assert.equal(event.prevented,true);assert.equal(event.stopped,true);assert.deepEqual(calls,[[0,true,1]]);
 const pointer={...event,currentTarget:{matches:()=>false},prevented:false,stopped:false};
 api.handleMeasureChordKey(pointer,0);assert.equal(pointer.prevented,false);assert.equal(calls.length,1);
});

test("stale generated lyric reference is not used for current timed highlighting",()=>{
 const value={duration:4,bars:[
  {number:1,start:0,lyrics:"opaque auto",lyrics_source:"auto"},
  {number:2,start:2,lyrics:"opaque manual",lyrics_source:"manual"}],
  lyrics:{ok:true,stale:true,lines:[{start:0,end:1,text:"opaque auto"}]}};
 const r=load(value);
 assert.match(r.lyricSummaryText(),/different or unavailable take/);
 assert.equal(r.lyricReferenceLinesForBar(0).length,0);
 assert.deepEqual(plain(r.lyricEntries()).map(row=>row.text),["opaque manual"]);
 assert.equal(r.barLyricText(value.bars[0]),"opaque auto");
});

test("invalid saved lyric clocks cannot create active seek regions or bar references",()=>{
 const value={duration:4,bars:[{start:0},{start:2}],lyrics:{ok:true,lines:[
  {start:NaN,end:1,text:"bad nan"},{start:-1,end:.2,text:"bad negative"},
  {start:1,end:0,text:"bad reversed"},{start:4,end:4,text:"bad endpoint"},
  {start:3,end:9,text:"bad overflow"},{start:true,end:2,text:"bad boolean"},
  {start:0,end:0,text:"valid initial cue"},{start:3.8,end:4,text:"valid tail"}
 ]}};
 const r=load(value);
 assert.deepEqual(plain(r.lyricEntries()).map(x=>[x.text,x.start,x.end]),[["valid initial cue",0,0],["valid tail",3.8,4]]);
 assert.deepEqual(plain(r.lyricReferenceLinesForBar(0)).map(x=>x.text),["valid initial cue"]);
 assert.deepEqual(plain(r.lyricReferenceLinesForBar(1)).map(x=>x.text),["valid tail"]);
 assert.equal(value.lyrics.lines.length,8);
});
