const test=require('node:test'),assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
const BassTuning=require('../../src/renderer/bass-tuning');
const alpha=require('../../src/renderer/vendor/alphatab/alphaTab.min.js');
const {bassChartNotes,bassRhythm}=loadScript('src/renderer/bass-view.js',['bassChartNotes','bassRhythm'],{BassTuning});
function score(notes,starts=[0,2,4],duration=6){
  const bars=starts.map((start,i)=>({start,bass_events:i?[]:notes}));
  const chart={duration,time_signature:'4/4',bars};
  if(starts[1]===.5)bars[0].pickup_beats=1;
  const original=JSON.stringify(chart);
  const {AlphaTabScore}=loadScript('src/renderer/alphatab-score.js',['AlphaTabScore'],{
    state:{chart,bassStrings:4},BassTuning,bassChartNotes,bassRhythm,barEndTime:i=>starts[i+1]??duration,
    chordEventsForBar:()=>[],chartKeyText:()=>''
  });
  const fixture=AlphaTabScore.buildFixture('bass');
  const result=AlphaTabScore.createScore(alpha,fixture);
  assert.equal(JSON.stringify(chart),original);
  const written=Array.from(result.audit).filter(e=>e.source.sourceIndex!==null);
  return {...result,fixture,written,bars:result.score.tracks[0].staves[0].bars};
}
const note=(midi,start,end,confidence=.95)=>({midi,start,end,attack_start:start,confidence});
for(const pitch of [40,45]){
  test('two bass attacks survive a shared barline with their own strings and ties, second MIDI '+pitch,()=>{
    const {bars,fixture,audit,written}=score([note(40,.5,2.75),note(pitch,1.5,3.25)]);
    assert.deepEqual(bars.map(b=>b.voices.length),[2,2,2]);
    assert.deepEqual(written.filter(e=>!e.beat.notes[0].tieOrigin).map(e=>e.beat.absolutePlaybackStart),[960,2880]);
    const tails=written.filter(e=>e.bar===1&&e.beat.playbackStart===0);
    assert.equal(tails.length,2);
    assert.equal(new Set(tails.map(e=>e.beat.notes[0].string)).size,2);
    for(const {beat,source} of tails){
      const n=beat.notes[0],origin=n.tieOrigin;
      assert.equal(origin.beat.voice.bar.index,0);
      assert.equal(origin.string,n.string);
      const prior=audit.find(e=>e.beat===origin.beat);
      assert.equal(fixture.measures[0].notes[prior.source.sourceIndex].attack_start,fixture.measures[1].notes[source.sourceIndex].attack_start);
    }
    assert.ok(fixture.measures.every(m=>!m.model.diagnostics.length));
  });
}
test('bass voices keep a common pickup clock, independent grids, and source indexes after a voice rests',()=>{
  const {bars,score:rendered,audit,written,fixture}=score([note(40,0,.5),note(45,.25,1),note(40,1.02,1.06),note(40,1.25,1.5)],[0,.5,2.5],4.5);
  assert.equal(rendered.masterBars[0].isAnacrusis,true);
  assert.equal(bars[0].voices.length,2);
  for(const [i,bar] of bars.entries())for(const voice of bar.voices)
    assert.equal(voice.beats.reduce((s,b)=>s+b.playbackDuration,0),i?3840:960);
  assert.ok(audit.every((e,i)=>!i||e.beat.absolutePlaybackStart>=audit[i-1].beat.absolutePlaybackStart));
  assert.deepEqual(written.filter(e=>!e.beat.notes[0].tieOrigin).map(e=>fixture.measures[e.bar].notes[e.source.sourceIndex].start),[0,.25,1.02,1.25]);
  assert.equal(written.find(e=>e.bar===1).beat.notes[0].tieOrigin.realValue,45);
});
test('unsupported second voice falls back to standard notation and retains the exact pitch',()=>{
  const {written,diagnostics,effectiveMode}=score([note(40,0,1),note(18,0,1)]);
  assert.equal(effectiveMode,'notation');
  assert.deepEqual(written.map(e=>e.beat.notes[0].realValue),[40,18]);
  assert.equal(diagnostics[0].sourceIndex,1);
});
test('a third overlapping voice still reports the affected source note',()=>{
  const {fixture}=score([note(40,0,1),note(45,0,1),note(50,0,1)]);
  assert.deepEqual(Array.from(fixture.measures[0].model.diagnostics,d=>d.sourceIndex),[2]);
});
test('a held second voice stays tied across a whole bar of rests in the first voice',()=>{
  const {written,bars}=score([note(40,0,1),note(45,.5,5),note(42,4.5,5)]);
  const middle=bars[1].voices;
  assert.ok(middle[0].beats.every(b=>!b.notes.length));
  const sustain=middle[1].beats[0].notes[0];
  assert.equal(sustain.tieOrigin.realValue,45);
  assert.equal(sustain.tieDestination.realValue,45);
  assert.deepEqual(written.filter(e=>!e.beat.notes[0].tieOrigin).map(e=>e.beat.absolutePlaybackStart),[0,960,8640]);
});
test('notes touching at a boundary remain separate attacks in one voice',()=>{
  const {bars,written}=score([note(40,1,2),note(40,2,3)]);
  assert.ok(bars.every(b=>b.voices.length===1));
  assert.deepEqual(written.filter(e=>!e.beat.notes[0].tieOrigin).map(e=>e.beat.absolutePlaybackStart),[1920,3840]);
});
test('bar clipping cannot erase a confirmed short attack or promote a low-confidence sliver',()=>{
  for(const [a,b,bar] of [[1.965,2.005,0],[1.995,2.035,1],[1.98,2.02,0]]){
    const {written,bars}=score([note(40,a,b)]);
    assert.equal(bars[0].voices.length,1);
    assert.deepEqual(written.map(e=>e.bar),[bar]);
    assert.equal(score([note(40,a,b,.4)]).written.length,0);
  }
  assert.deepEqual(score([note(40,1.999,2.5)]).written.map(e=>e.bar),[1]);
});
