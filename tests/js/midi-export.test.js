const test = require('node:test');
const assert = require('node:assert/strict');
const {loadScript, plain} = require('./helpers/load-script');

test('MIDI export sends note timing but not waveform data, confidence or private paths', () => {
  const {midiExportData} = loadScript('src/renderer/actions.js',['midiExportData']);
  const source = {
    title:'Song', tempo:88, time_signature:'4/4', source_path:'/private/file',
    bars:[{bass_events:[{start:0,end:.5,midi:38,attack_start:0,confidence:.9}], chord:'D'}],
    drums:{ok:true,events:[{time:0,instrument:'kick',score:.9}], waveform:[1,2]},
    melody:{ok:true,events:[{start:.5,end:1,midi:50,pitch_midi:50.1}]},
  };
  const before=JSON.stringify(source);
  assert.deepEqual(plain(midiExportData(source)), {
    title:'Song',tempo:88,time_signature:'4/4',
    bars:[{bass_events:[{start:0,end:.5,midi:38,attack_start:0}]}],
    drums:{ok:true,events:[{time:0,instrument:'kick'}]},
    melody:{ok:true,events:[{start:.5,end:1,midi:50}]}
  });
  assert.equal(JSON.stringify(source),before);
});
