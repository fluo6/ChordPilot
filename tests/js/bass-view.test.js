const test = require('node:test');
const assert = require('node:assert/strict');
const {loadScript, plain} = require('./helpers/load-script');
const BassTuning=require('../../src/renderer/bass-tuning.js');

function bass() {
  const {measuredBassMidi} = loadScript('src/renderer/bars.js',['measuredBassMidi'],{
    pitchIndex:note=>['C','C#','D','Eb','E','F','F#','G','Ab','A','Bb','B'].indexOf(note)
  });
  return loadScript('src/renderer/bass-view.js',['bassPositions','bassBarNotes','bassChartNotes','activeBassNote'],{measuredBassMidi,BassTuning});
}
const cell=(start,end,midi)=>({start,end,bass_reference:{pitch_class:midi%12,detected_pitches:[{midi,strength:1}]}});

test('measured reattacks stay separate while clipped pieces of one attack stay tied',()=>{
  const {bassChartNotes}=bass();
  const chart={duration:2,bars:[
    {start:0,bass_events:[{start:0,end:.6,midi:37,attack_start:0},{start:.6,end:1,midi:37,attack_start:.6}]},
    {start:1,bass_events:[{start:1,end:1.4,midi:37,attack_start:.6},{start:1.4,end:2,midi:37,attack_start:1.4}]}]};
  const snapshot=JSON.stringify(chart);
  const notes=bassChartNotes(chart,4);
  assert.deepEqual(plain(notes[0]).map(n=>[n.start,n.end]),[[0,.6],[.6,1]]);
  assert.deepEqual(plain(notes[1]).map(n=>[n.start,n.end]),[[1,1.4],[1.4,2]]);
  assert.equal(notes[0][0].continuesToNext,false);
  assert.equal(notes[0][1].continuesToNext,true);
  assert.equal(notes[1][0].continuesFromPrevious,true);
  assert.equal(notes[1][1].continuesFromPrevious,false);
  assert.equal(JSON.stringify(chart),snapshot);
});

test('bass chart keeps measured notes, cross-bar fingering and ties when transposed',()=>{
  const {bassChartNotes}=bass();
  const chart={duration:6,key_offset:2,bars:[
    {start:0,bass_events:[{start:0,end:1.5,midi:28},{start:1.5,end:2.5,midi:33}]},
    {start:2,bass_events:[]},{start:4,bass_events:[]}
  ]};
  const saved=JSON.stringify(chart);
  const notes=bassChartNotes(chart,4);
  assert.deepEqual(plain(notes[0]).map(n=>[n.start,n.end,n.midi]),[[0,1.5,30],[1.5,2,35]]);
  assert.deepEqual(plain(notes[1]).map(n=>[n.start,n.end,n.midi]),[[2,2.5,35]]);
  assert.equal(notes[0][1].continuesToNext,true);
  assert.equal(notes[1][0].continuesFromPrevious,true);
  assert.deepEqual(plain(notes[0][1].position),plain(notes[1][0].position));
  assert.deepEqual(plain(notes[2]),[]);
  assert.equal(JSON.stringify(chart),saved);
});

test('bass chart respects tuning and never invents a bass note from a chord root',()=>{
  const {bassChartNotes}=bass();
  const chart={duration:4,key_offset:-5,bars:[{start:0,bass_events:[{start:0,end:2,midi:28}]},
    {start:2,chord:'C',bass_reference:{note:'C',pitch_class:0}}]};
  assert.equal(bassChartNotes(chart,4)[0][0].position,null);
  assert.deepEqual(plain(bassChartNotes(chart,5)[0][0].position),{string:5,fret:0});
  assert.deepEqual(plain(bassChartNotes(chart,5)[1]),[]);
});

test('bass chart preserves ties for notes that extend beyond the displayed chart',()=>{
  const {bassChartNotes}=bass();
  const notes=bassChartNotes({duration:2,bars:[{start:0,bass_events:[{start:-.25,end:2.25,midi:31}]}]},4)[0];
  assert.equal(notes[0].start,0);
  assert.equal(notes[0].end,2);
  assert.equal(notes[0].continuesFromPrevious,true);
  assert.equal(notes[0].continuesToNext,true);
});

test('bass preview uses independent fundamentals and timings ahead of chord-cell peaks',()=>{
  const {bassBarNotes,activeBassNote}=bass();
  const bar={start:1,bass_events:[{start:.9,end:1.4,midi:31,confidence:.95},
    {start:1.42,end:1.55,midi:38,confidence:.91},{start:1.6,end:2.1,midi:43,confidence:.97}],
    chord_events:[{start:1,end:2,...cell(1,2,50)}]};
  const notes=bassBarNotes(bar,2,4);
  assert.deepEqual(plain(notes).map(n=>[n.start,n.end,n.midi]),[[1,1.4,31],[1.42,1.55,38],[1.6,2,43]]);
  assert.equal(activeBassNote(notes,1.5).midi,38);
  assert.deepEqual(plain(bassBarNotes({...bar,bass_events:[]},2,4)),[]);
});

test('verified periodic fundamental supplies its measured octave even if overtone peaks are louder',()=>{
  const {measuredBassMidi}=loadScript('src/renderer/bars.js',['measuredBassMidi'],{});
  assert.equal(measuredBassMidi({method:'periodicity',pitch_class:7,midi:31},[{midi:43,strength:1}]),31);
});

test('independent bass timings survive edited bar starts by reading the complete saved track',()=>{
  const {bassBarNotes}=bass();
  const track=[{start:0,end:1,midi:31},{start:1,end:2,midi:36}];
  const bar={start:0,bass_events:[track[0]]};
  assert.deepEqual(plain(bassBarNotes(bar,1.2,4,track)).map(n=>[n.start,n.end,n.midi]),[[0,1,31],[1,1.2,36]]);
});

test('bass positions use sounding octaves, standard 4/5/6-string tuning and 24 frets',()=>{
  const {bassPositions}=bass();
  assert.deepEqual(plain(bassPositions(28,4)),[{string:4,fret:0}]);
  assert.deepEqual(plain(bassPositions(23,4)),[]);
  assert.deepEqual(plain(bassPositions(23,5)),[{string:5,fret:0}]);
  assert.deepEqual(plain(bassPositions(24,5)),[{string:5,fret:1}]);
  assert.deepEqual(plain(bassPositions(23,6)),[{string:6,fret:0}]);
  assert.deepEqual(plain(bassPositions(48,6)[0]),{string:1,fret:0});
  assert.deepEqual(plain(bassPositions(72,6)),[{string:1,fret:24}]);
  assert.equal(bassPositions(44,4)[0].fret,1);
  assert.deepEqual(plain(bassPositions(68,5)),[]);
});

test('bass fingering follows a nearby fretted hand position through octave phrases',()=>{
  const {bassBarNotes}=bass();
  for(const strings of [4,5]) {
    const bass_events=[31,38,43,31,36,31,33,36].map((midi,i)=>({start:i*.2,end:(i+1)*.2,midi}));
    const notes=bassBarNotes({start:0,bass_events},1.6,strings);
    assert.deepEqual(plain(notes).map(n=>n.position),[
      {string:4,fret:3},{string:3,fret:5},{string:2,fret:5},{string:4,fret:3},
      {string:3,fret:3},{string:4,fret:3},{string:4,fret:5},{string:3,fret:3}
    ]);
  }
});

test('a tied bass note keeps its string and fret across independently displayed bars',()=>{
  const {bassBarNotes}=bass();
  const track=[{start:0,end:1.5,midi:28},{start:1.5,end:2,midi:33},
    {start:2,end:2.5,midi:33},{start:2.5,end:4,midi:30}];
  const first=bassBarNotes({start:0,bass_events:track.slice(0,2)},2,4,track);
  const second=bassBarNotes({start:2,bass_events:track.slice(2)},4,4,track);
  assert.deepEqual(plain(first.at(-1).position),plain(second[0].position));
  assert.equal(first.at(-1).continuesToNext,true);
  assert.equal(second[0].continuesFromPrevious,true);
});

test('bass bar preview preserves cell timing, merges repeated notes and switches at exact boundaries',()=>{
  const {bassBarNotes,activeBassNote}=bass();
  const bar={start:0,chord_events:[{start:0,end:2,debug:{cells:[cell(-.2,.5,28),cell(.5,1,28),cell(1,1.5,33),cell(1.5,2.5,35)]}}]};
  const saved=JSON.stringify(bar);
  const notes=bassBarNotes(bar,2,4);
  assert.deepEqual(plain(notes).map(({start,end,midi,position})=>({start,end,midi,position})),[
    {start:0,end:1,midi:28,position:{string:4,fret:0}},
    {start:1,end:1.5,midi:33,position:{string:3,fret:0}},
    {start:1.5,end:2,midi:35,position:{string:3,fret:2}}
  ]);
  assert.equal(activeBassNote(notes,.99).midi,28);
  assert.equal(activeBassNote(notes,1).midi,33);
  assert.equal(activeBassNote(notes,2),null);
  assert.equal(JSON.stringify(bar),saved);
});

test('bass preview keeps gaps and out-of-range pitches without guessing legacy octaves or chord roots',()=>{
  const {bassBarNotes,activeBassNote}=bass();
  assert.deepEqual(plain(bassBarNotes({start:0,end:2,chord:'C',bass_reference:{note:'C',pitch_class:0}},2,4)),[]);
  const bar={start:0,end:2,debug:{cells:[cell(0,.5,24),{start:.5,end:1},cell(1,2,24)]}};
  const notes=bassBarNotes(bar,2,4);
  assert.equal(notes.length,2);
  assert.equal(notes[0].position,null);
  assert.equal(activeBassNote(notes,.75),null);
  assert.equal(bassBarNotes(bar,2,5)[0].position.fret,1);
});

test('bass timing remains independent of chord boundary moves, splits and merges',()=>{
  const {bassBarNotes}=bass();
  const edits=loadScript('src/renderer/chord-events.js',['moveChordBoundary','splitChordEvent','mergeChordEvents']);
  const events=[{start:0,end:1,chord:'E',debug:{cells:[cell(0,1,28)]}},
    {start:1,end:2,chord:'A',debug:{cells:[cell(1,2,33)]}}];
  const expected=[[0,1,28],[1,2,33]];
  const notes=chord_events=>plain(bassBarNotes({start:0,chord_events},2,4)).map(n=>[n.start,n.end,n.midi]);
  assert.deepEqual(notes(edits.moveChordBoundary(events,0,1.5)),expected);
  assert.deepEqual(notes(edits.splitChordEvent(events,0,.5)),expected);
  assert.deepEqual(notes(edits.mergeChordEvents(events,0)),expected);
});

test('playback refreshes bass independently when an edited chord hides a source-cell boundary',()=>{
  const {bassBarNotes,activeBassNote}=bass();
  const helpers=loadScript('src/renderer/chord-events.js',['barChordEvents','activeChordEvent']);
  const bar={start:0,chord:'E',chord_events:[
    {start:0,end:1.5,chord:'E',debug:{cells:[cell(0,1.25,28)]}},
    {start:1.5,end:2,chord:'A',debug:{cells:[cell(1.25,2,33)]}}
  ]};
  const state={chart:{duration:2,beat_times:[0,.5,1,1.5],bars:[bar]},selectedIndex:0,selectedChordEventIndex:0,
    activeIndex:0,activeChordEventIndex:0,activeBeatNumber:3,activeDetailSpectrumStart:0};
  const audioPlayer={currentTime:1.3};
  let midi=null;
  const {updateActiveBarFromPlayback}=loadScript('src/renderer/bars.js',['updateActiveBarFromPlayback'],{
    ...helpers,state,elements:{audioPlayer},hasChart:()=>true,
    renderDetailBass:(bar,end,time)=>{midi=activeBassNote(bassBarNotes(bar,end,4),time)?.midi;},
    updateRowState:()=>assert.fail('Should reuse the existing detail pane')
  });
  updateActiveBarFromPlayback();
  assert.equal(midi,33);
});
test('detail bass planning is reused during the playback clock but invalidates on any related source edit',()=>{
 const review=loadScript('src/renderer/transcription-review.js',['reviewedBassTrack','hasReviewedBassEvents','effectiveTranscriptionEvents','transcriptionBasis','setTranscriptionCorrection']);
 const {detailBassNotes,bassBarNotes}=loadScript('src/renderer/bass-view.js',['detailBassNotes','bassBarNotes'],{...review,BassTuning});
 const chart={duration:4,beat_times:[0,.5,1,1.5,2,2.5,3,3.5],bars:[{start:0,bass_events:[{start:.1,end:1,midi:40}]},
  {start:2,bass_events:[{start:2.1,end:3,midi:45}]}]};
 const bar=chart.bars[1];
 const first=detailBassNotes(chart,bar,4,4);
 assert.deepEqual(plain(first),plain(bassBarNotes(bar,4,4,review.reviewedBassTrack(chart))));
 assert.equal(detailBassNotes(chart,bar,4,4),first);
 chart.bars[0].bass_events[0].midi=42;
 const changed=detailBassNotes(chart,bar,4,4);assert.notEqual(changed,first);
 assert.deepEqual(plain(changed),plain(bassBarNotes(bar,4,4,review.reviewedBassTrack(chart))));
 review.setTranscriptionCorrection(chart,bar,4,'bass',[{start:2.1,end:3,midi:41}]);
 assert.equal(detailBassNotes(chart,bar,4,4)[0].midi,41);
 assert.notEqual(detailBassNotes(chart,bar,4,5),changed);
});

test('overlapping performed bass dyads cannot assign two held pitches to one string',()=>{
 const {bassFingerings}=loadScript('src/renderer/bass-view.js',['bassFingerings'],{BassTuning});
 // Rainer Wind, Bonedo Vultures variation, bar 4 (published score + matched WAV).
 const phrase=[{midi:42,start:7.2,end:7.5},{midi:47,start:7.5,end:7.65},{midi:49,start:7.65,end:8.4},{midi:52,start:7.8,end:8.4},{midi:33,start:8.4,end:8.7}];
 const original=JSON.stringify(phrase);
 bassFingerings(phrase,4);
 assert.ok(phrase.every(n=>n.position));
 assert.notEqual(phrase[2].position.string,phrase[3].position.string);
 assert.ok(Math.abs(phrase[2].position.fret-phrase[3].position.fret)<=4);
 assert.equal(JSON.stringify(phrase.map(({position,...note})=>note)),original);
 // All five simultaneous pitches cannot have distinct strings on a 4-string bass.
 const crowded=[32,37,42,47,52].map(midi=>({midi,start:0,end:1}));
 bassFingerings(crowded,4);
 const placed=crowded.filter(n=>n.position);
 assert.equal(placed.length,4);
 assert.equal(new Set(placed.map(n=>n.position.string)).size,placed.length);
});

test('held bass dyad prefers an open-string alternative over avoidable wide fretted stretch',()=>{
 const {bassFingerings}=loadScript('src/renderer/bass-view.js',['bassFingerings'],{BassTuning});
 const notes=[{midi:33,start:0,end:1},{midi:55,start:0,end:1}];
 bassFingerings(notes,4);
 assert.ok(notes.every(n=>n.position));
 assert.notEqual(notes[0].position.string,notes[1].position.string);
 assert.ok(notes.some(n=>n.position.fret===0)||Math.abs(notes[0].position.fret-notes[1].position.fret)<=4);
});

test('saved MIDI pitches beyond detector range remain visible and are playable only on matching tuning',()=>{
  const {bassChartNotes}=bass();
  // A valid imported high-register event: a six-string bass has a C string.
  // The four- and five-string views must flag it, not silently omit evidence.
  const chart={duration:2,bars:[{start:0,bass_events:[
    {start:0,end:1.5,midi:70,attack_start:0}
  ]},{start:1,bass_events:[]}]};
  const snapshot=JSON.stringify(chart);
  for(const strings of [4,5,6]){
    const notes=bassChartNotes(chart,strings);
    assert.deepEqual(plain(notes).flat().map(n=>[n.start,n.end,n.midi]),[[0,1,70],[1,1.5,70]]);
    assert.equal(notes[0][0].continuesToNext,true);
    assert.equal(notes[1][0].continuesFromPrevious,true);
    assert.deepEqual(plain(notes[0][0].position),strings===6?{string:1,fret:22}:null);
    assert.deepEqual(plain(notes[1][0].position),plain(notes[0][0].position));
  }
  assert.equal(JSON.stringify(chart),snapshot);
});

test('transposing an imported bass note beyond valid MIDI fails without changing evidence',()=>{
  const {bassChartNotes}=bass();
  for(const [midi,key_offset] of [[0,-1],[127,1]]) {
    const chart={duration:2,key_offset,bars:[{start:0,bass_events:[{start:0,end:1,midi}]}]};
    const snapshot=JSON.stringify(chart);
    assert.throws(()=>bassChartNotes(chart,4),/outside the notation range/);
    assert.equal(JSON.stringify(chart),snapshot);
  }
});

test('automatic score tuning retains high playable TAB pitches without using unplayable outliers to infer an instrument',()=>{
  const recommend=midis=>BassTuning.recommendedStringCount(midis.map(midi=>({midi})));
  assert.equal(recommend([68]),6);
  assert.equal(recommend([24,72]),6);
  assert.equal(recommend([24,67]),5);
  assert.equal(recommend([28,67]),4);
  assert.equal(recommend([20,75,42]),4);
  assert.equal(recommend([]),4);
});

test('mixed legacy and explicit saved attack provenance cannot produce a one-way tie',()=>{
 const {bassChartNotes}=bass();
 for(const explicit of [0,1]){
   const a={start:0,end:1,midi:40},b={start:1,end:2,midi:40};
   if(explicit===0)a.attack_start=0;else b.attack_start=1;
   const chart={duration:2,bars:[{start:0,bass_events:[a]},{start:1,bass_events:[b]}]};
   for(const strings of [4,5,6]){
     const [left,right]=bassChartNotes(chart,strings);
     assert.equal(left[0].continuesToNext,false);
     assert.equal(right[0].continuesFromPrevious,false);
   }
 }
});

test('saved note crossing into a bar without a bass lane keeps its tail and still displays later fallback evidence',()=>{
 const {bassChartNotes}=bass();
 const chart={duration:4,bars:[{start:0,bass_events:[{start:1.5,end:2.5,midi:33,attack_start:1.5}]},
   {start:2,debug:{cells:[cell(2,2.5,40),cell(2.5,4,43)]}}]};
 const before=JSON.stringify(chart);
 for(const strings of [4,5,6]){
   const [first,next]=bassChartNotes(chart,strings);
   assert.deepEqual(plain(next.map(n=>[n.start,n.end,n.midi])),[[2,2.5,33],[2.5,4,43]]);
   assert.ok(first.at(-1).continuesToNext);assert.ok(next[0].continuesFromPrevious);
   assert.deepEqual(plain(first.at(-1).position),plain(next[0].position));
 }
 assert.equal(JSON.stringify(chart),before);
});

test('sparse bass inspector prioritises measured tails without transposing its source evidence',()=>{
 const {measuredBassMidi}=loadScript('src/renderer/bars.js',['measuredBassMidi']);
 const {detailBassNotes}=loadScript('src/renderer/bass-view.js',['detailBassNotes'],{BassTuning,measuredBassMidi});
 const chart={duration:4,key_offset:2,bars:[{start:0,bass_events:[{start:1.5,end:2.5,midi:33,attack_start:1.5}]},
   {start:2,debug:{cells:[cell(2,3,40),cell(3,4,43)]}}]};
 const current=()=>plain(detailBassNotes(chart,chart.bars[1],4,4).map(n=>[n.start,n.end,n.midi]));
 assert.deepEqual(current(),[[2,2.5,33],[2.5,3,40],[3,4,43]]);
 chart.bars[0].bass_events[0].end=2.75;
 assert.deepEqual(current(),[[2,2.75,33],[2.75,3,40],[3,4,43]]);
});

test('shared bass attacks keep their cross-bar ties when another sounding pitch separates the saved fragments',()=>{
 const {bassChartNotes}=bass();
 for(const pitches of [[35,48],[48,35],[31,38,45]])for(const count of [4,5,6])for(const key_offset of [-2,0,2]){
   const bars=[0,1,2].map((start,i)=>({start,bass_events:(i===1?[...pitches].reverse():pitches)
     .map(midi=>({start,end:start+1,midi,attack_start:midi===pitches[1]&&start===2?2:0}))}));
   const chart={bars,duration:3,key_offset},before=JSON.stringify(chart);
   const observed=bassChartNotes(chart,count);
   for(const [i,bar] of observed.entries()){
     assert.equal(bar.length,pitches.length);
     for(const n of bar){
       const repeated=n.midi===pitches[1]+key_offset;
       assert.equal(n.continuesFromPrevious,i>0&&!(repeated&&i===2));
       assert.equal(n.continuesToNext,i<2&&!(repeated&&i===1));
       if(n.continuesFromPrevious)assert.deepEqual(plain(n.position),plain(observed[i-1].find(p=>p.midi===n.midi).position));
     }
   }
   assert.equal(JSON.stringify(chart),before);
 }
});

test('an explicitly reviewed gap between interleaved same-attack bass pieces is not filled',()=>{
 const {bassChartNotes}=bass(); const chart={duration:3,bars:[{start:0,bass_events:[
   {start:0,end:.998,midi:40,attack_start:0,reviewed_end:true},{start:.3,end:1.5,midi:47,attack_start:.3},
   {start:1,end:2,midi:40,attack_start:0,reviewed_start:true}]}]};
 const observed=bassChartNotes(chart,4)[0].filter(n=>n.midi===40);
 assert.deepEqual(plain(observed.map(n=>[n.start,n.end])),[[0,.998],[1,2]]);
});

test('interleaved same-pitch reattacks keep each explicit source attack joined through the barline',()=>{
  const {bassBarNotes,bassChartNotes}=bass();
  const first=[{start:.5,end:2,midi:40,attack_start:.5},{start:1.5,end:2,midi:40,attack_start:1.5}];
  const second=[{start:2,end:2.75,midi:40,attack_start:.5},{start:2,end:3.25,midi:40,attack_start:1.5}];
  const chart={duration:4,bars:[{start:0,bass_events:first},{start:2,bass_events:second}]};
  const snapshot=JSON.stringify(chart);
  for(const strings of [4,5,6]){
    const phrase=bassBarNotes({start:0},4,strings,[...first,...second]);
    assert.deepEqual(plain(phrase.map(n=>[n.start,n.end,n.attack_start])),[[.5,2.75,.5],[1.5,3.25,1.5]]);
    const [a,b]=bassChartNotes(chart,strings);
    for(const row of a){
      const tail=b.find(n=>n.attack_start===row.attack_start);
      assert.equal(row.continuesToNext,true);
      assert.equal(tail.continuesFromPrevious,true);
      assert.deepEqual(plain(row.position),plain(tail.position));
    }
    assert.ok(a.every(n=>n.position));
    assert.notEqual(a[0].position.string,a[1].position.string);
  }
  assert.equal(JSON.stringify(chart),snapshot);
});
