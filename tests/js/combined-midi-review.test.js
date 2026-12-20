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
  assert.deepEqual(plain(dispatched),[['all',null,'with-accompaniment']]);
  assert.match(statuses.at(-1), /3 reviewed drum attacks/);
});
