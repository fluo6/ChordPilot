const { test } = require('node:test');
const assert = require('node:assert/strict');
const {loadScript,plain} = require('./helpers/load-script');

test('edited bend export preserves the recorded isolated-lead identity without leaking its path', async () => {
  const chart={title:'Example',tempo:120,time_signature:'4/4',duration:2,beat_times:[0,.5,1,1.5],
    bars:[{start:0}],melody:{ok:true,source:'vocals_lead',fingerprint:'isolated-r2',
      path:'/private/performer.wav',events:[{start:.2,end:.5,midi:60}]}};
  const sent=[], dialogs=[];
  const { exportChart } = loadScript('src/renderer/actions.js',['exportChart'],{
    state:{chart},hasChart:()=>true,syncMetaToState:()=>{},beginLoading:()=>()=>{},setStatus:()=>{},
    showErrorDialog:(_,message)=>dialogs.push(message),document:{getElementById:()=>({value:'melody-edited-with-contour'})},
    window:{chordPilot:{exportReviewedMelodyMidi:(...args)=>{sent.push(args);return {matched_contours:1,unmatched_contours:0};}}},
    reviewedMelodyTrack:c=>c.melody.events,transcriptionBasis:()=>null,
  });
  await exportChart('midi');
  assert.deepEqual(dialogs,[]);
  assert.equal(sent[0][0],'melody');
  assert.deepEqual(plain(sent[0][1].melody),{
    ok:true,source:'vocals_lead',fingerprint:'isolated-r2',events:[{start:.2,end:.5,midi:60}],
  });
});
