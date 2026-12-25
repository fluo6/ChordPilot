const {test} = require('node:test');
const assert = require('node:assert/strict');
const {loadScript,plain} = require('./helpers/load-script');

test('combined reviewed export asks native picker, not the unsaved chart path', async () => {
  const dispatched = [], errors = [], statuses=[];
  const {exportChart} = loadScript('src/renderer/actions.js',['exportChart'],{
    state:{chart:{title:'Unsaved edits',bars:[],privateMedia:'/local/private.wav'}},
    hasChart:()=>true,syncMetaToState:()=>{},beginLoading:()=>()=>{},setStatus:entry=>statuses.push(entry),
    showErrorDialog:(_,error)=>errors.push(error),
    document:{getElementById:()=>({value:'all-with-contour-and-drum-velocity-piano'})},
    window:{chordPilot:{
      exportReviewedMelodyMidi:(...args)=>{dispatched.push(args);return {reviewed_attacks:3};},
      exportChart:()=>{throw Error('must select a saved session and both review files');}
    }}
  });
  await exportChart('midi');
  assert.deepEqual(errors,[]);
  assert.deepEqual(plain(dispatched),[['all',null,'with-accompaniment',[]]]);
  assert.match(statuses.at(-1), /3 reviewed drum attacks/);
});
test('edited combined mode uses a sanitised projection and forwards current fingerprints', async () => {
  const called=[], errors=[], statuses=[];
  const chart={bars:[],title:'Test',beat_times:[],melody:{ok:true,source:'vocals',fingerprint:'voice'},drums:{ok:true,fingerprint:'kit'},privateMedia:'/private.wav'};
  const {exportChart}=loadScript('src/renderer/actions.js',['exportChart'],{
    state:{chart},hasChart:()=>true,syncMetaToState:()=>{},beginLoading:()=>()=>{},setStatus:s=>statuses.push(s),
    showErrorDialog:(_,error)=>errors.push(String(error)),document:{getElementById:()=>({value:'all-edited-with-contour-and-drum-velocity-piano'})},
    reviewedDrumTrack:()=>[],reviewedMelodyTrack:()=>[],
    window:{chordPilot:{exportReviewedMelodyMidi:(...args)=>{called.push(plain(args));return {reviewed_attacks:2,skipped_reviewed_attacks:1,matched_contours:3,unmatched_contours:4};}}}
  });
  await exportChart('midi');
  assert.deepEqual(errors,[]);assert.equal(called.length,1);const [track,p,mode]=called[0];
  assert.equal(track,'all');assert.equal(mode,'with-accompaniment');assert.equal(p.midi_track,'all');
  assert.equal(p.drums.fingerprint,'kit');assert.equal(p.melody.fingerprint,'voice');assert.equal(p.melody.source,'vocals');assert.equal('privateMedia' in p,false);
  assert.match(statuses.at(-1),/Drum attacks skipped: 1.*Contours matched: 3, skipped: 4/);
  chart.drums.stale=true;await exportChart('midi');assert.equal(called.length,1);assert.match(errors.at(-1), /Reanalyse Drums/);
});

test('reviewed contour-only export protects all current project paths even when the selected saved review is older', async () => {
  const sent=[];
  const state={sessionPath:'/current/session.json',audio:{path:'/current/live.wav',coverPath:'/current/cover.png'},
    audioPreview:{path:'/current/preview.wav',stems:{stems:[{path:'/current/preview-stem.wav'}]}},
    chart:{bars:[],source_path:'/current/relinked.wav',lyrics:{source_path:'/current/lyrics.wav'},stems:{stems:[{path:'/current/voice.wav'}],extra_stems:[{path:'/current/lead.wav'}]}}};
  const {exportChart}=loadScript('src/renderer/actions.js',['exportChart'],{
    state,hasChart:()=>true,syncMetaToState:()=>{},beginLoading:()=>()=>{},setStatus:()=>{},showErrorDialog:(_,e)=>{throw Error(e)},
    document:{getElementById:()=>({value:'melody-with-contour'})},
    window:{chordPilot:{exportReviewedMelodyMidi:(...args)=>sent.push(args)}}
  });
  await exportChart('midi');
  assert.deepEqual(plain(sent[0][3]),['/current/session.json','/current/live.wav','/current/cover.png','/current/relinked.wav','/current/lyrics.wav','/current/preview.wav','/current/voice.wav','/current/lead.wav','/current/preview-stem.wav']);
});
