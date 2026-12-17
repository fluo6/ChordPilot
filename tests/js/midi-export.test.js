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
