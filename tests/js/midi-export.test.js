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
