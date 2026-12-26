const test = require('node:test');
const assert = require('node:assert/strict');
const { createReviewPacket, checkProposal } = require('../../scripts/experimental/ai-chart-review.cjs');
const session = {
  app: 'ChordPilot', version: 1, audio: { path: 'PRIVATE/file.wav', coverUrl:'data:PRIVATE' },
  chart: {title:'Example',duration:4, key:'D', native_key:'C', key_offset:2, beat_times:[0,.5,1,1.5,2,2.5,3,3.5],
    downbeat_times:[0,2], waveform:'PRIVATE', stems:[{path:'PRIVATE'}], bars:[
      {number:1,start:0,section:'Verse',time_signature:'4/4',chord:'D',chord_events:[
        {start:0,end:1,chord:'D',evidence:{detected_notes:[{note:'C',strength:0.9}],spectrum:{secret:'PRIVATE'}}},
        {start:1,end:2,chord:'G',manual:true,evidence_stale:true}],bass_events:[{start:0,end:1,midi:36,note:'C2'}]},
      {number:2,start:2,chord:'D',chord_events:[{start:2,end:4,chord:'D'}]}
    ]}
};
const bytes = Buffer.from(JSON.stringify(session));
const suggestion = {bar_index:0,event_index:0,start:0,end:1,from:'D',to:'Dm7',reason:'Possible minor third; listen.'};
const proposal = packet => ({schema:'chordpilot.ai-proposal.v1',session_sha256:packet.session_sha256,suggestions:[suggestion]});

test('compact packet preserves exact clock and locks manual bars without leaking media',()=>{
  const p=createReviewPacket(bytes);
  assert.deepEqual(p.beat_times,session.chart.beat_times);
  assert.deepEqual(p.downbeat_times,session.chart.downbeat_times);
  assert.equal(p.key_offset,2);
  assert.equal(p.bars[0].events[0].chord,'D');
  assert.equal(p.bars[0].events[0].evidence.notes[0].note,'C');
  assert.equal(p.bars[0].events[1].proposal_allowed,false);
  assert.equal(p.bars[1].end,4);
  assert.equal(JSON.stringify(p).includes('PRIVATE'),false);
});
test('advisory proposal is bound to exact saved bytes and event time/current label',()=>{
  const p=createReviewPacket(bytes);
  assert.equal(checkProposal(p,proposal(p)).suggestions.length,1);
  for(const delta of [{session_sha256:'bad'},{suggestions:[{...suggestion,from:'C'}]},{suggestions:[{...suggestion,start:.001}]},{suggestions:[{...suggestion,event_index:1,start:1,end:2,from:'G'}]},{suggestions:[suggestion,suggestion]},{suggestions:[{...suggestion,to:'\n'}]}]){
    assert.throws(()=>checkProposal(p,{...proposal(p),...delta}));
  }
  assert.throws(()=>checkProposal(createReviewPacket(Buffer.from(JSON.stringify({...session, saved_at:'changed'}))),proposal(p)));
});
test('legacy fallback is visible but is not a valid edit target',()=>{
  const copy=structuredClone(session);delete copy.chart.bars[1].chord_events;
  const p=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.equal(p.bars[1].events[0].chord,'D');
  assert.equal(p.bars[1].events[0].proposal_allowed,false);
});

test('a detector backup from one correction locks just changed events and reports why',()=>{
  const copy=structuredClone(session), bar=copy.chart.bars[0];
  const detected=structuredClone(bar.chord_events);
  detected[1]={start:1,end:2,chord:'F'};
  bar.transcription_review={chords:{detected,capture_bounds:[0,2],capture_offset:2}};
  // Dominant manual summary is not a separate edit to an untouched sibling.
  bar.manual=true;bar.evidence_stale=true;
  const p=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.equal(p.bars[0].events[0].proposal_allowed,true);
  assert.equal(p.bars[0].events[1].proposal_allowed,false);
  assert.equal(checkProposal(p,proposal(p)).suggestions.length,1);
  // Legacy unflagged changed labels are still protected by the capture.
  delete bar.chord_events[1].manual;delete bar.chord_events[1].evidence_stale;
  const q=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.equal(q.bars[0].events[0].proposal_allowed,true);
  assert.equal(q.bars[0].events[1].proposal_allowed,false);
});

test('capture offset is transposed using the renderer, not compared in the wrong key',()=>{
  const copy=structuredClone(session), bar=copy.chart.bars[0];
  bar.transcription_review={chords:{capture_bounds:[0,2],capture_offset:0,detected:[
    {start:0,end:1,chord:'C'}, {start:1,end:2,chord:'F'}
  ]}};
  const p=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.equal(p.bars[0].events[0].proposal_allowed,true);
  assert.equal(p.bars[0].events[1].proposal_allowed,false);
  bar.transcription_review.chords.capture_bounds=[0,3];
  const q=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.equal(q.bars[0].events[0].proposal_allowed,false);
});

test('verified chord reviews, including stale verification snapshots, remain protected',()=>{
  const copy=structuredClone(session),bar=copy.chart.bars[0];
  bar.transcription_review={chords:{verified:{events:JSON.stringify(bar.chord_events)}}};
  let p=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.equal(p.bars[0].events[0].proposal_allowed,false);
  assert.equal(p.bars[1].events[0].proposal_allowed,true);
  bar.transcription_review.chords.verified.events='not json';
  p=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.equal(p.bars[0].events[0].proposal_allowed,false);
});

test('accepts supported written chord forms only, never arbitrary labels or injection',()=>{
  const p=createReviewPacket(bytes);
  for(const to of ['C','Ebmaj9','F♯m7♭5','G6/9/B','Cm(maj7)','E♭7(♯11)','Cø7','FΔ7','C-9','B#maj7/Fb','CMadd9','N.C.']){
    assert.equal(checkProposal(p,{...proposal(p),suggestions:[{...suggestion,to}]}).suggestions[0].to,to);
  }
  for(const to of ['C7unknown','Chello','C💥','Cmaj7/E/G','C7;DROP','C<script>','Cmaj7\u200b','C\t7','C7\u2028oops','C#b','C13no3','C7(b13#9)','C7(foo)','CM7b5','C7/','C7/5','C7 major','Cbb','C 7','C maj7','C7\r','Cmaj7/Eb7','F#susbanana']){
    assert.throws(()=>checkProposal(p,{...proposal(p),suggestions:[{...suggestion,to}]}),undefined,to);
  }
});

test('pending split, merge or boundary shifts do not masquerade as untouched capture events',()=>{
  const copy=structuredClone(session),bar=copy.chart.bars[0];
  const detected=[{start:0,end:.75,chord:'D'},{start:.75,end:1.5,chord:'F'},
    {start:1.5,end:2,chord:'A'}];
  bar.chord_events=[{start:0,end:1.5,chord:'D'},{start:1.5,end:2,chord:'A'}];
  bar.transcription_review={chords:{detected,capture_offset:2,capture_bounds:[0,2]}};
  const p=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.deepEqual(p.bars[0].events.map(e=>e.proposal_allowed),[false,true]);
  assert.ok(p.bars[0].events[0].proposal_locks.includes('changed-or-protected-capture'));
});

test('partial historical verification protects overlapping spans, invalid receipts fail closed',()=>{
  const copy=structuredClone(session),bar=copy.chart.bars[0];
  // A stale previous snapshot covers only the earlier span.
  bar.chord_events[1]={start:1,end:2,chord:'G'};
  bar.transcription_review={chords:{verified:{events:JSON.stringify([bar.chord_events[0]])}}};
  let p=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.deepEqual(p.bars[0].events.map(e=>e.proposal_allowed),[false,true]);
  assert.ok(p.bars[0].events[0].proposal_locks.includes('reviewed-span'));
  bar.transcription_review.chords.verified.events='[{"start":3,"end":4,"chord":"C"}]';
  p=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.deepEqual(p.bars[0].events.map(e=>e.proposal_allowed),[false,false]);
  assert.ok(p.bars[0].events[0].proposal_locks.includes('unresolved-review-receipt'));
});

test('legacy numeric strings cannot become proposal target bounds',()=>{
  const copy=structuredClone(session);
  copy.chart.bars[1].chord_events[0].end='4';
  const p=createReviewPacket(Buffer.from(JSON.stringify(copy)));
  assert.equal(p.bars[1].events[0].proposal_allowed,false);
});

test("review packet labels actual estimated model clock and safe engine provenance",()=>{
 const copy=structuredClone(session);
 copy.chart.analysis_engine={rhythm_engine:'sheetsage2 estimated clock',chord_engine:'sheetsage2-refined',
   bass_engine:'dettato',drum_engine:'dettato',melody_engine:'sheetsage2-refined',lyrics_engine:'C:/PRIVATE/secret.py',
   options:{rhythm_engine:'onset'}};
 const packet=createReviewPacket(Buffer.from(JSON.stringify(copy)));
 assert.equal(packet.rhythm_engine,'sheetsage2 estimated clock');
 assert.match(packet.grid_status,/estimated/i);
 assert.equal(packet.engine_provenance.chord_engine,'sheetsage2-refined');
 assert.equal(packet.engine_provenance.bass_engine,'dettato');
 assert.equal(packet.engine_provenance.lyrics_engine,undefined);
 assert.equal(JSON.stringify(packet).includes('PRIVATE'),false);
 copy.chart.analysis_engine.bass_engine='classic (source-time fragments reprojected onto model grid)';
 copy.chart.analysis_engine.sheetsage_clock={model_end:3.8,recording_end:4.0};
 const modelPkt=createReviewPacket(Buffer.from(JSON.stringify(copy)));
 assert.equal(modelPkt.engine_provenance.bass_engine,'classic (source-time fragments reprojected onto model grid)');
 assert.deepEqual(modelPkt.sheetsage_clock,{model_end:3.8,recording_end:4.0});
});
