const test = require('node:test');
const assert = require('node:assert/strict');
const {loadScript, plain} = require('./helpers/load-script');

test('MIDI export sends note timing but not waveform data, confidence or private paths', () => {
  const {midiExportData} = loadScript('src/renderer/actions.js',['midiExportData']);
  const source = {
    title:'Song', tempo:88, time_signature:'4/4', beat_times:[0,.64,1.37], source_path:'/private/file',
    bars:[{start:0,time_signature:'3/4',bass_events:[{start:0,end:.5,midi:38,attack_start:0,confidence:.9}], chord:'D'}],
    drums:{ok:true,events:[{time:0,instrument:'kick',score:.9}], waveform:[1,2]},
    melody:{ok:true,events:[{start:.5,end:1,midi:50,pitch_midi:50.1}]},
  };
  const before=JSON.stringify(source);
  assert.deepEqual(plain(midiExportData(source)), {
    title:'Song',tempo:88,time_signature:'4/4',midi_track:'all',beat_times:[0,.64,1.37],
    bars:[{start:0,time_signature:'3/4',bass_events:[{start:0,end:.5,midi:38,attack_start:0}]}],
    drums:{ok:true,events:[{time:0,instrument:'kick'}]},
    melody:{ok:true,events:[{start:.5,end:1,midi:50}]}
  });
  const single = plain(midiExportData(source, 'drums'));
  assert.equal(single.midi_track,'drums');
  assert.deepEqual(single.drums.events,[{time:0,instrument:'kick'}]);
  assert.deepEqual(single.bars[0].bass_events,[]);
  assert.deepEqual(single.melody,{ok:false,events:[]});
  assert.equal(JSON.stringify(source),before);
});

test('MIDI can include current drum edits while the original-export option is unchanged', () => {
  const review = loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','reviewedDrumTrack']);
  const {midiExportData} = loadScript('src/renderer/actions.js',['midiExportData'],review);
  const chart={title:'Song',tempo:90,time_signature:'4/4',duration:4,bars:[{start:0},{start:2}],
    drums:{ok:true,model:'ADTOF',fingerprint:'raw-1',events:[
      {time:.2,instrument:'kick',score:.8},{time:.2,instrument:'hihat',score:.7},{time:2.25,instrument:'tom',score:.85}
    ]}};
  review.setTranscriptionCorrection(chart,chart.bars[0],2,'drums',[
    {time:.2,instrument:'snare'},{time:.2,instrument:'hihat'},{time:1.5,instrument:'kick'}
  ]);
  const snapshot=JSON.stringify(chart);
  const before=plain(midiExportData(chart,'drums'));
  const after=plain(midiExportData(chart,'drums-reviewed'));
  assert.equal(after.midi_track,'drums');
  assert.equal(after.title,'Song - drum edits');
  assert.deepEqual(before.drums.events,[{time:.2,instrument:'kick'},{time:.2,instrument:'hihat'},{time:2.25,instrument:'tom'}]);
  assert.deepEqual(after.drums.events,[{time:.2,instrument:'snare'},{time:.2,instrument:'hihat'},{time:1.5,instrument:'kick'},{time:2.25,instrument:'tom'}]);
  assert.deepEqual(plain(midiExportData(chart,'all')).drums,before.drums);
  assert.equal(JSON.stringify(chart),snapshot);
  chart.drums.stale=true;
  assert.throws(()=>midiExportData(chart,'drums-reviewed'),/reanalyse drums/i);
  chart.drums.stale=false;
  chart.bars[1].start=1.9;
  assert.throws(()=>midiExportData(chart,'drums-reviewed'),/stale drum edit/i);
  assert.deepEqual(plain(midiExportData(chart,'drums')).drums,before.drums);
});

test('reviewed dettato exports reassemble overlapping bass sustains before resolving same-pitch attacks',()=>{
  const {midiExportData,reviewedMusicxmlChart}=loadScript('src/renderer/actions.js',['midiExportData','reviewedMusicxmlChart'],{barChordEvents:()=>[]});
  const chart={duration:6,bass_transcription:{engine:'dettato'},bars:[
    {start:0,bass_events:[{start:.5,end:2,midi:40,attack_start:.5},{start:1.5,end:2,midi:40,attack_start:1.5}]},
    {start:2,bass_events:[{start:2,end:2.25,midi:40,attack_start:1.5},{start:2,end:4,midi:40,attack_start:.5}]},
    {start:4,bass_events:[{start:4,end:5,midi:40,attack_start:.5},{start:4,end:5,midi:41,attack_start:4}]}
  ]};
  const before=JSON.stringify(chart);
  const spans=exported=>plain(exported.bars.flatMap(bar=>bar.bass_events.map(n=>[n.start,n.end,n.midi])));
  const expected=[[.5,5,40],[1.5,2.25,40],[4,5,41]];
  for(const mode of ['bass-reviewed','all-reviewed','all-reviewed-with-accompaniment']){
    assert.deepEqual(spans(midiExportData(chart,mode)),expected);
  }
  assert.deepEqual(spans(reviewedMusicxmlChart(chart,'full-score')),expected);
  for(const mode of ['bass','all','all-with-accompaniment'])assert.deepEqual(spans(midiExportData(chart,mode)),spans(chart));
  assert.equal(JSON.stringify(chart),before);
  delete chart.bass_transcription;
  assert.deepEqual(spans(midiExportData(chart,'bass-reviewed')),spans(chart));
});

test('reviewed dettato projection respects a cut, a real reattack and a missing attack identity',()=>{
  const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','effectiveTranscriptionEvents']);
  const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],review);
  const chart={duration:4,bass_transcription:{engine:'dettato'},bars:[
    {start:0,bass_events:[{start:1,end:2,midi:40,attack_start:1}]},
    {start:2,bass_events:[{start:2,end:3,midi:40,attack_start:1}]}
  ]};
  const tail=chart.bars[1].bass_events[0];
  for(const attack of [2,undefined]){
    tail.attack_start=attack;
    assert.equal(midiExportData(chart,'bass-reviewed').bars[1].bass_events.length,1);
  }
  tail.attack_start=1;
  review.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:1,end:1.9,midi:40}]);
  const bars=midiExportData(chart,'bass-reviewed').bars;
  assert.equal(bars[0].bass_events[0].end,1.9);
  assert.equal(bars[1].bass_events[0].start,2);
});

test('edited bass MIDI keeps the source attack across a shortened continuation', () => {
  const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','effectiveTranscriptionEvents']);
  const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],review);
  const chart={title:'Overjoyed',tempo:90,time_signature:'4/4',duration:57.96,bars:[
    {start:52.2,bass_events:[{start:55.07483,end:55.08,midi:34,attack_start:55.07483}]},
    {start:55.08,bass_events:[{start:55.08,end:56.391837,midi:34,attack_start:55.07483},
                            {start:56.571429,end:57.868481,midi:34,attack_start:56.571429}]}
  ]};
  const bar=chart.bars[1];
  review.setTranscriptionCorrection(chart,bar,57.96,'bass',bar.bass_events.map((note,i)=>i===0?{...note,end:56.241837}:note));
  const snapshot=JSON.stringify(chart),raw=plain(midiExportData(chart,'bass')),edited=plain(midiExportData(chart,'bass-reviewed'));
  assert.equal(edited.midi_track,'bass');
  assert.equal(edited.title,'Overjoyed - bass edits');
  assert.equal(raw.bars[1].bass_events[0].end,56.391837);
  assert.equal(edited.bars[1].bass_events[0].end,56.241837);
  assert.equal(edited.bars[1].bass_events[0].attack_start,edited.bars[0].bass_events[0].attack_start);
  assert.deepEqual(edited.bars[1].bass_events[1],raw.bars[1].bass_events[1]);
  assert.equal(JSON.stringify(chart),snapshot);
  chart.duration=57.85;
  assert.throws(()=>midiExportData(chart,'bass-reviewed'),/stale bass edit/i);
});

test('edited bass MIDI can preserve a deliberate mute without falling back to the raw note',()=>{
  const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','effectiveTranscriptionEvents']);
  const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],review);
  const bar={start:0,bass_events:[{start:.1,end:.5,midi:31}]};
  const chart={tempo:90,bars:[bar,{start:2,bass_events:[{start:2.25,end:2.5,midi:36}]}],duration:4};
  review.setTranscriptionCorrection(chart,bar,2,'bass',[]);
  const edited=plain(midiExportData(chart,'bass-reviewed'));
  assert.deepEqual(edited.bars[0].bass_events,[]);
  assert.equal(edited.bars[1].bass_events[0].midi,36);
  assert.equal(midiExportData(chart,'bass').bars[0].bass_events[0].midi,31);
});

test('edited multitrack MIDI combines bass, drum and melody edits',()=>{
  const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','effectiveTranscriptionEvents','reviewedDrumTrack','reviewedMelodyTrack']);
  const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],review);
  const bar={start:0,bass_events:[{start:.1,end:1,midi:31}]};
  const chart={title:'Song',tempo:90,bars:[bar],duration:2,drums:{ok:true,events:[{time:.2,instrument:'kick'}]},
    melody:{ok:true,events:[{start:.3,end:.55,midi:62}]}};
  review.setTranscriptionCorrection(chart,bar,2,'bass',[{start:.1,end:.75,midi:31}]);
  review.setTranscriptionCorrection(chart,bar,2,'drums',[{time:.2,instrument:'snare'}]);
  review.setTranscriptionCorrection(chart,bar,2,'melody',[{start:.3,end:.55,midi:64}]);
  const raw=plain(midiExportData(chart)),edited=plain(midiExportData(chart,'all-reviewed'));
  assert.equal(edited.midi_track,'all');
  assert.equal(edited.bars[0].bass_events[0].end,.75);
  assert.equal(edited.drums.events[0].instrument,'snare');
  assert.equal(edited.melody.events[0].midi,64);
  assert.equal(raw.melody.events[0].midi,62);
  delete chart.drums; delete bar.transcription_review.drums;
  assert.equal(plain(midiExportData(chart,'all-reviewed')).bars[0].bass_events[0].end,.75);
});

test('edited melody shortens a sustained continuation without splitting its attack or losing pre-grid audio',()=>{
  const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','reviewedMelodyTrack']);
  const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],review);
  const chart={title:'Song',key_offset:2,duration:7,bars:[{start:1},{start:3},{start:5}],melody:{ok:true,events:[
    {start:.25,end:.55,midi:63},{start:.9,end:4.55,midi:64},{start:4.7,end:5.5,midi:65},
    {start:5.5,end:5.7,midi:65}
  ]}};
  review.setTranscriptionCorrection(chart,chart.bars[1],5,'melody',[
    {start:3,end:4.25,midi:64},{start:4.7,end:5,midi:65}
  ]);
  const snapshot=JSON.stringify(chart);
  const raw=plain(midiExportData(chart,'melody')),edited=plain(midiExportData(chart,'melody-reviewed'));
  assert.equal(edited.midi_track,'melody');
  assert.deepEqual(raw.melody.events,chart.melody.events);
  assert.deepEqual(edited.melody.events,[{start:.25,end:.55,midi:63},{start:.9,end:4.25,midi:64},
    {start:4.7,end:5.5,midi:65},{start:5.5,end:5.7,midi:65}]);
  assert.equal(JSON.stringify(chart),snapshot);
  chart.melody.stale=true;
  assert.throws(()=>midiExportData(chart,'melody-reviewed'),/reanalyse.*melody/i);
  chart.melody.stale=false;
  chart.bars[1].start=2.8;
  assert.throws(()=>midiExportData(chart,'melody-reviewed'),/stale melody edit/i);
  assert.deepEqual(plain(midiExportData(chart,'melody')).melody,raw.melody);
});

test('muting a middle vocal tie removes only that span and changing its pitch creates a new attack',()=>{
  const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','reviewedMelodyTrack']);
  const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],review);
  const chart={duration:6,bars:[{start:0},{start:2},{start:4}],melody:{ok:true,events:[{start:1,end:5,midi:64}]}};
  const bar=chart.bars[1],edited=()=>plain(midiExportData(chart,'melody-reviewed')).melody.events;
  review.setTranscriptionCorrection(chart,bar,4,'melody',[]);
  assert.deepEqual(edited(),[{start:1,end:2,midi:64},{start:4,end:5,midi:64}]);
  review.setTranscriptionCorrection(chart,bar,4,'melody',[{start:2,end:4,midi:66}]);
  assert.deepEqual(edited(),[{start:1,end:2,midi:64},{start:2,end:4,midi:66},{start:4,end:5,midi:64}]);
});

test('moving onset within its first bar keeps the untouched continuation',()=>{
 const r=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','reviewedMelodyTrack']);
 const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],r);
 const chart={duration:6,bars:[{start:0},{start:2},{start:4}],melody:{ok:true,events:[{start:1,end:5,midi:64},{start:5,end:5.5,midi:64}]}};
 r.setTranscriptionCorrection(chart,chart.bars[0],2,'melody',[{start:1.1,end:2,midi:64}]);
 assert.deepEqual(plain(midiExportData(chart,'melody-reviewed')).melody.events,[{start:1.1,end:5,midi:64},{start:5,end:5.5,midi:64}]);
});
test('combined export refuses to drop unavailable edited melody',()=>{
 const r=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','reviewedMelodyTrack']);
 const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],r);
 const chart={duration:2,bars:[{start:0}],melody:{ok:true,events:[{start:1,end:1.5,midi:64}]}};
 r.setTranscriptionCorrection(chart,chart.bars[0],2,'melody',[{start:1,end:1.4,midi:64}]);
 chart.melody.ok=false;
 assert.throws(()=>midiExportData(chart,'all-reviewed'),/Reanalyse Vocal Melody/);
});
test('moving sustained melody onset to downbeat or across a barline keeps ties without merging adjacent attacks',()=>{
 const r=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','reviewedMelodyTrack']);
 const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],r);
 const downbeat={duration:6,bars:[{start:0},{start:2},{start:4}],melody:{ok:true,events:[{start:1,end:5,midi:64},{start:5,end:5.5,midi:64}]}};
 r.setTranscriptionCorrection(downbeat,downbeat.bars[0],2,'melody',[{start:0,end:2,midi:64}]);
 assert.deepEqual(plain(midiExportData(downbeat,'melody-reviewed')).melody.events,[{start:0,end:5,midi:64},{start:5,end:5.5,midi:64}]);
 const crossed={duration:6,bars:[{start:0},{start:2},{start:4}],melody:{ok:true,events:[{start:1,end:5,midi:64},{start:5,end:5.5,midi:64}]}};
 r.setTranscriptionCorrection(crossed,crossed.bars[0],2,'melody',[]);
 r.setTranscriptionCorrection(crossed,crossed.bars[1],4,'melody',[{start:2.5,end:4,midi:64}]);
 assert.deepEqual(plain(midiExportData(crossed,'melody-reviewed')).melody.events,[{start:2.5,end:5,midi:64},{start:5,end:5.5,midi:64}]);
 const adjacent={duration:6,bars:[{start:0},{start:2},{start:4}],melody:{ok:true,events:[{start:1,end:2,midi:64},{start:2,end:5,midi:64}]}};
 r.setTranscriptionCorrection(adjacent,adjacent.bars[0],2,'melody',[{start:1.1,end:2,midi:64}]);
 assert.deepEqual(plain(midiExportData(adjacent,'melody-reviewed')).melody.events,[{start:1.1,end:2,midi:64},{start:2,end:5,midi:64}]);
});
test('retimed bass onset preserves outgoing tie while combined export refuses unavailable edited drums',()=>{
 const r=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','effectiveTranscriptionEvents','reviewedDrumTrack']);
 const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],r);
 const chart={duration:4,bars:[
  {start:0,bass_events:[{start:1,end:2,midi:40,attack_start:1}]},
  {start:2,bass_events:[{start:2,end:3.5,midi:40,attack_start:1}]}
 ],drums:{ok:true,events:[{time:.2,instrument:'kick'}]}};
 r.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:1.1,end:2,midi:40}]);
 assert.equal(plain(midiExportData(chart,'bass-reviewed')).bars[0].bass_events[0].attack_start,1);
 r.setTranscriptionCorrection(chart,chart.bars[0],2,'drums',[{time:.2,instrument:'snare'}]);
 chart.drums.ok=false;
 assert.throws(()=>midiExportData(chart,'all-reviewed'),/Reanalyse Drums/);
});

test('reviewed bass exports start and end provenance independently',()=>{
  const r=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','effectiveTranscriptionEvents','reviewedDrumTrack','reviewedMelodyTrack']);
  const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],r);
  const chart={duration:4,tempo:120,bars:[{start:0,bass_events:[{start:1,end:1.9995,midi:40,attack_start:1}]},
    {start:2,bass_events:[{start:2,end:3,midi:40,attack_start:1}]}]};
  const raw=JSON.stringify(midiExportData(chart,'bass'));
  r.setTranscriptionCorrection(chart,chart.bars[1],4,'bass',[{start:2,end:2.8,midi:40}]);
  for(const mode of ['bass-reviewed','all-reviewed']){
    const corrected=plain(midiExportData(chart,mode)).bars;
    assert.equal(corrected[0].bass_events[0].reviewed_end,undefined);
    assert.equal(corrected[1].bass_events[0].reviewed_start,undefined);
    assert.equal(corrected[1].bass_events[0].reviewed_end,true);
  }
  r.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:1,end:1.999,midi:40}]);
  const gap=plain(midiExportData(chart,'bass-reviewed')).bars[0].bass_events[0];
  assert.equal(gap.reviewed_start,undefined);
  assert.equal(gap.reviewed_end,true);
  assert.equal(JSON.stringify(midiExportData(chart,'bass')),raw);
});

test('generated accompaniment is explicitly opt-in and exports only chart symbol spans', () => {
  const chordEvents=loadScript('src/renderer/chord-events.js',['barChordEvents']);
  const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],chordEvents);
  const chart={title:'Song',duration:8,bars:[
    {start:0,chord:'Wrong summary',chord_events:[{start:0,end:1,chord:'C/E',debug:{secret:5}},{start:2,end:4,chord:'N.C.'}]},
    {start:4,chord:'F',bass_events:[{start:4,end:5,midi:36}]},
    {start:6,chord:'Bad fallback',chord_events:[]}
  ]};
  const raw=plain(midiExportData(chart,'all'));
  const generated=plain(midiExportData(chart,'accompaniment'));
  assert.equal(raw.accompaniment_events,undefined);
  assert.equal(generated.midi_track,'accompaniment');
  assert.match(generated.title,/generated accompaniment/i);
  assert.deepEqual(generated.bars[1].bass_events,[]);
  assert.deepEqual(generated.accompaniment_events,[{start:0,end:1,chord:'C/E'},
    {start:2,end:4,chord:'N.C.'},{start:4,end:6,chord:'F'},{start:6,end:8,chord:'Bad fallback'}]);
  const combined=plain(midiExportData(chart,'all-with-accompaniment'));
  assert.equal(combined.midi_track,'all');
  assert.deepEqual(combined.bars,raw.bars);
  assert.deepEqual(combined.accompaniment_events,generated.accompaniment_events);
});

test('generated accompaniment adds to edited exports without changing stale-review guards', () => {
  const chords=loadScript('src/renderer/chord-events.js',['barChordEvents']);
  const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','reviewedDrumTrack','effectiveTranscriptionEvents']);
  const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],{...chords,...review});
  const chart={title:'Song',duration:2,bars:[{start:0,chord:'C/E',bass_events:[{start:0,end:1,midi:31}]}],
    drums:{ok:true,events:[{time:0,instrument:'kick'}]}};
  review.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:0,end:1,midi:32}]);
  const raw=plain(midiExportData(chart,'all-reviewed'));
  const after=plain(midiExportData(chart,'all-reviewed-with-accompaniment'));
  assert.deepEqual(after.bars,raw.bars);
  assert.equal(after.bars[0].bass_events[0].midi,32);
  assert.deepEqual(after.accompaniment_events,[{start:0,end:2,chord:'C/E'}]);
  chart.drums.stale=true;
  assert.throws(()=>midiExportData(chart,'all-reviewed-with-accompaniment'),/reanalyse drums/i);
});


test('empty event list uses the same legacy chord as the chart in every generated mode', () => {
  const {barChordEvents} = loadScript('src/renderer/chord-events.js', ['barChordEvents']);
  const {midiExportData} = loadScript('src/renderer/actions.js', ['midiExportData'], {barChordEvents});
  const chart = {duration:4, bars:[{start:0, chord:'C/E', chord_events:[]}, {start:2, chord:'G7'}]};
  const expected = [{start:0, end:2, chord:'C/E'}, {start:2, end:4, chord:'G7'}];
  assert.deepEqual(plain(chart.bars.flatMap((bar,i) => barChordEvents(bar, chart.bars[i+1]?.start ?? 4))), expected);
  const modes = ['accompaniment','all-with-accompaniment','all-reviewed-with-accompaniment'];
  for (const mode of modes) assert.deepEqual(plain(midiExportData(chart,mode).accompaniment_events), expected);
  // Editing a legacy summary does not materialize an event array.
  chart.bars[0].chord = 'F/A';
  chart.bars[0].manual = true;
  for (const mode of modes) assert.equal(midiExportData(chart,mode).accompaniment_events[0].chord,'F/A');
  assert.deepEqual(chart.bars[0].chord_events, []);
});

test('generated accompaniment transposes chords back to concert pitch when chart has key_offset', () => {
  const chordEvents = loadScript('src/renderer/chord-events.js', ['barChordEvents']);
  const transpose = loadScript('src/renderer/transpose.js', ['transposeChordText'], {
    PITCH_NAMES: ['C','Db','D','Eb','E','F','Gb','G','Ab','A','Bb','B'],
    ENHARMONIC_TO_PITCH: { 'C#':'Db','D#':'Eb','F#':'Gb','G#':'Ab','A#':'Bb' }
  });
  const {midiExportData} = loadScript('src/renderer/actions.js', ['midiExportData'], { ...chordEvents, ...transpose });
  const chart = {
    title: 'Transposed', key: 'D', detected_key: 'C', key_offset: 2, duration: 4,
    bars: [
      { start: 0, chord: 'D/F#', chord_events: [{ start: 0, end: 1, chord: 'D/F#' }, { start: 1, end: 2, chord: 'N.C.' }], bass_events: [{ start: 0, end: 1, midi: 40 }] },
      { start: 2, chord: 'A7' }
    ]
  };
  const before = JSON.stringify(chart);
  for (const mode of ['accompaniment', 'all-with-accompaniment']) {
    const exported = plain(midiExportData(chart, mode));
    assert.deepEqual(exported.accompaniment_events, [
      { start: 0, end: 1, chord: 'C/E' },
      { start: 1, end: 2, chord: 'N.C.' },
      { start: 2, end: 4, chord: 'G7' }
    ]);
  }
  assert.equal(JSON.stringify(chart), before);
});

test('reviewed polyphonic bass projection retains both distinct-pitch intervals and raw export stays unchanged',()=>{
 const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','effectiveTranscriptionEvents']);
 const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],review);
 const chart={title:'Synthetic double-stop',tempo:120,time_signature:'4/4',duration:4,beat_times:[0,.5,1,1.5,2,2.5,3,3.5],
  bars:[{start:0,bass_events:[{start:.1,end:2,midi:40,attack_start:.1},{start:.5,end:2,midi:47,attack_start:.5}]},
        {start:2,bass_events:[{start:2,end:2.7,midi:40,attack_start:.1},{start:2,end:3.1,midi:47,attack_start:.5}]}]};
 const before=JSON.stringify(midiExportData(chart,'bass'));
 review.setTranscriptionCorrection(chart,chart.bars[1],4,'bass',[{start:2,end:2.7,midi:40},{start:2,end:3,midi:47}]);
 const out=plain(midiExportData(chart,'bass-reviewed'));
 assert.deepEqual(out.bars[1].bass_events.map(n=>[n.start,n.end,n.midi,n.attack_start]),[[2,2.7,40,.1],[2,3,47,.5]]);
 assert.equal(JSON.stringify(midiExportData(chart,'bass')),before);
});
