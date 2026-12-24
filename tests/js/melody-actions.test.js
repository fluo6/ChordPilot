const test=require('node:test'),assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
const {savedAudioFingerprint,isOriginalSourceUnverified}=loadScript('src/renderer/actions.js',['savedAudioFingerprint','isOriginalSourceUnverified']);
const {preserveTrackReviews}=loadScript('src/renderer/transcription-review.js',['preserveTrackReviews']);
const StemManifest=require('../../src/renderer/stem-manifest');
function setup(analyzeMelody){
  const state={chart:{melody:{ok:true,events:[{midi:60}]}},audio:{path:'song'}};
  const nop=()=>{};
  const api=loadScript('src/renderer/melody-actions.js',['analyzeMelody','prepareMelodyStems','preserveMelodyAnalysis'],{
    state,savedAudioFingerprint,isOriginalSourceUnverified,StemManifest,preserveTrackReviews,window:{chordPilot:{analyzeMelody}},hasChart:()=>true,setAnalysisActive:nop,updateButtons:nop,renderBars:nop,addJob:nop,finishJob:nop,
    appendLog:nop,setStatus:message=>{state.status=message;},showErrorDialog:nop,renderHome:nop,renderStems:nop});
  return {state,...api};
}
test('failed melody jobs retain the previous score and expose useful diagnostics',async()=>{
  const api=setup(async()=>{throw Error('Model missing');}),previous=api.state.chart.melody;
  await api.analyzeMelody();assert.equal(api.state.chart.melody,previous);assert.match(api.state.melodyError.message,/Model missing/);assert.equal(api.state.melodyBusy,false);
});
test('a melody completion cannot overwrite another session',async()=>{
  let finish;const api=setup(()=>new Promise(resolve=>finish=resolve)),original=api.state.chart;
  const job=api.analyzeMelody();api.state.chart={};finish({ok:true,events:[{midi:72}]});await job;
  assert.equal(api.state.chart.melody,undefined);assert.equal(original.melody.events[0].midi,60);
});

test('voice identity review survives an identical cached result and is dropped for changed notes',async()=>{
  for(const [midi,kept] of [[60,true],[61,false]]){
    const api=setup(async()=>({ok:true,fingerprint:'a',events:[{midi}]}));
    api.state.chart.melody.fingerprint='a';api.state.chart.melody.voice_review={melody_fingerprint:'a',intervals:[]};
    await api.analyzeMelody();assert.equal(Boolean(api.state.chart.melody.voice_review),kept);
  }
});
test('reanalysis preserves melody but marks a changed source stale',()=>{
  const {preserveMelodyAnalysis}=setup(()=>{}),previous={melody:{ok:true,events:[]},stems:{stems:[{name:'vocals',path:'a'}]}};
  const next={stems:{stems:[{name:'vocals',path:'b'}]}};preserveMelodyAnalysis(next,previous);assert.equal(next.melody.stale,true);
});
test('chord reanalysis retains matching melody reviews and archives changed bar intervals',()=>{
  const {preserveMelodyAnalysis}=setup(()=>{}),entry={events:[{start:0,end:1,midi:72}],basis:'original'};
  const previous={duration:4,melody:{ok:true,events:[]},stems:{stems:[{name:'vocals',path:'a'}]},bars:[{start:0,transcription_review:{melody:entry}},{start:2}]};
  const same={duration:4,stems:previous.stems,bars:[{start:0},{start:2}]};preserveMelodyAnalysis(same,previous);
  assert.deepEqual(JSON.parse(JSON.stringify(same.bars[0].transcription_review.melody)),entry);
  const changed={duration:4,stems:previous.stems,bars:[{start:.1},{start:2}]};preserveMelodyAnalysis(changed,previous);
  assert.equal(changed.melody.previous_reviews.length,1);assert.equal(changed.melody.previous_reviews[0].start,0);
  assert.equal(changed.bars[0].transcription_review,undefined);
});

test('isolated melody request is explicit and preservation follows actual analyzed lane',async()=>{
  const calls=[];const api=setup(async p=>{calls.push(p);return {ok:true,events:[],source:p.melodySource||'vocals'};});
  const stems={ok:true,stems:[{name:'vocals',path:'v'}],extra_stems:[{name:'vocals_lead',path:'lead'}]};
  api.state.chart.stems=stems;
  await api.analyzeMelody();assert.equal(calls.at(-1).melodySource,undefined);
  await api.analyzeMelody(true,'vocals_lead');assert.equal(calls.at(-1).melodySource,'vocals_lead');
  const old=api.state.chart;
  const changed={stems:{...stems,extra_stems:[{name:'vocals_lead',path:'second-lead'}]}};
  api.preserveMelodyAnalysis(changed,old);
  assert.equal(changed.melody.stale,true);
  const same={stems:{...stems,stems:[{name:'vocals',path:'new-combined'}]}};
  api.preserveMelodyAnalysis(same,old);assert.equal(same.melody.stale,false);
});

test('a fallback to combined vocals cannot inherit a lead identity review',async()=>{
  const api=setup(async()=>({ok:true,source:'vocals',source_fallback:'vocals_lead',fingerprint:'same',events:[{midi:60}]}));
  Object.assign(api.state.chart.melody,{source:'vocals_lead',fingerprint:'same',voice_review:{melody_fingerprint:'same'}});
  await api.analyzeMelody(true,'vocals_lead');
  assert.equal(api.state.chart.melody.voice_review,undefined);
});

test("melody review status follows the selected available lead, not a stale duplicate estimate",async()=>{
  const api=setup(async()=>({ok:true,events:[],source:'vocals_lead'}));
  api.state.chart.stems={ok:true,extra_stems:[
    {name:'vocals_lead',path:'missing.wav',exists:false,model:'Karaoke 2 estimate'},
    {name:'vocals_lead',path:'valid.wav',model:'imported'}
  ]};
  await api.analyzeMelody(true,'vocals_lead');
  assert.match(api.state.status,/isolated lead$/);
});

test("a stale combined row cannot mask a change to the playable vocal source", () => {
  const {preserveMelodyAnalysis} = setup(() => {});
  const stems = path => ({ok:true, stems:[
    {name:"vocals", path:"missing", exists:false}, {name:"vocals", path}
  ]});
  const next = {stems:stems("new")};
  preserveMelodyAnalysis(next, {melody:{ok:true, events:[]}, stems:stems("old")});
  assert.equal(next.melody.stale, true);
});

test("web melody pins the first usable combined and selected lead take", async () => {
  const calls=[];const api=setup(async p=>{calls.push(p);return {ok:true,events:[]};});
  api.context.window.chordPilot.isWebRuntime=true;
  api.state.chart.stems={ok:true,stems:[{name:"vocals",id:"missing",exists:false},{name:"vocals",id:"v",url:"v.wav",content_sha256:"a".repeat(64)},{name:"vocals",id:"duplicate",url:"duplicate.wav"}],extra_stems:[{name:"vocals_lead",id:"l",url:"l.wav",content_sha256:"b".repeat(64)}]};
  await api.analyzeMelody();
  await api.analyzeMelody(false,"vocals_lead");
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].expectedStemIds)),{vocals:"v"});
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].expectedStemIds)),{vocals:"v",vocals_lead:"l"});
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].requestedTakeHashes)),{vocals:"a".repeat(64)});
  assert.deepEqual(JSON.parse(JSON.stringify(calls[1].requestedTakeHashes)),{vocals:"a".repeat(64),vocals_lead:"b".repeat(64)});
});

test("web melody prefers playable URL-backed vocal rows over unhydrated duplicates", async () => {
  const calls=[];const api=setup(async p=>{calls.push(p);return {ok:true,events:[]};});
  api.context.window.chordPilot.isWebRuntime=true;
  api.state.chart.stems={ok:true,stems:[{name:"vocals",id:"unhydrated"},{name:"vocals",id:"playable",url:"/api/media/playable"}],extra_stems:[{name:"vocals_lead",id:"unhydrated-lead"},{name:"vocals_lead",id:"playable-lead",url:"/api/media/playable-lead"}]};
  await api.analyzeMelody(false,"vocals_lead");
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0].expectedStemIds)),{vocals:"playable",vocals_lead:"playable-lead"});
});

test("desktop melody transcription pins the displayed combined and lead takes",async()=>{
 const requests=[];const app=setup(async p=>{requests.push(p);return {ok:true,events:[]};});
 app.state.chart.stems={ok:true,stems:[{name:"vocals",path:"old",exists:false},{name:"vocals",path:"v",url:"v"}],extra_stems:[{name:"vocals_lead",path:"l",url:"l"}]};
 await app.analyzeMelody();await app.analyzeMelody(false,"vocals_lead");
 assert.deepEqual(JSON.parse(JSON.stringify(requests[0].expectedStemPaths??null)),{vocals:"v"});
 assert.deepEqual(JSON.parse(JSON.stringify(requests[1].expectedStemPaths??null)),{vocals:"v",vocals_lead:"l"});
});
test('melody result cannot overwrite a score after the displayed lead take changes in the same chart',async()=>{
 let finish;const app=setup(()=>new Promise(resolve=>finish=resolve));
 app.state.chart.stems={ok:true,stems:[{name:'vocals',path:'combined'}],extra_stems:[{name:'vocals_lead',path:'lead'}]};
 const old=app.state.chart.melody,job=app.analyzeMelody(false,'vocals_lead');
 app.state.chart.stems.extra_stems[0]={name:'vocals_lead',path:'replacement'};
 finish({ok:true,source:'vocals_lead',events:[{midi:72}]});await job;
 assert.equal(app.state.chart.melody,old);
});

test("full reanalysis cannot treat a changed local vocal path with the same imported id as current",()=>{
 const {preserveMelodyAnalysis}=setup(()=>{});
 const bundle=path=>({ok:true,stems:[{name:'vocals',id:'legacy',path}]});
 const next={stems:bundle('new.wav')};
 preserveMelodyAnalysis(next,{melody:{ok:true,events:[]},stems:bundle('old.wav')});
 assert.equal(next.melody.stale,true);
});

test("late melody result cannot apply after source is invalidated without a project switch",async()=>{
 let finish; const app=setup(()=>new Promise(resolve=>finish=resolve)),old=app.state.chart.melody;
 const job=app.analyzeMelody();app.state.audio.exists=false;finish({ok:true,events:[{midi:72}]});await job;
 assert.equal(app.state.chart.melody,old);
});

test("identical isolated vocal bytes survive new registration, but a changed digest invalidates old review",()=>{
 const {preserveMelodyAnalysis}=setup(()=>{}), hash="a".repeat(64),other="b".repeat(64);
 const prior={melody:{ok:true,source:"vocals_lead",events:[]},stems:{ok:true,extra_stems:[{name:"vocals_lead",path:"old",content_sha256:hash}]}};
 for(const [path,digest,stale] of [["new",hash,false],["old",other,true]]){
   const next={stems:{ok:true,extra_stems:[{name:"vocals_lead",path,content_sha256:digest}]}};
   preserveMelodyAnalysis(next,prior);assert.equal(next.melody.stale,stale);
 }
});

test("preparing vocal stems keeps the unchanged drum review and stales only changed vocals",async()=>{
 const api=setup(()=>{}), hash="a".repeat(64),other="b".repeat(64);
 const chart=api.state.chart;chart.drums={ok:true,events:[]};
 chart.stems={ok:true,stems:[{name:"drums",path:"d",content_sha256:hash},{name:"vocals",path:"v",content_sha256:hash}]};
 api.context.window.chordPilot.prepareStems=async()=>({ok:true,stems:[{name:"drums",path:"d2",content_sha256:hash},{name:"vocals",path:"v",content_sha256:other}]});
 await api.prepareMelodyStems();assert.equal(chart.drums.stale,false);assert.equal(chart.melody.stale,true);
});

test("superseded voice-role review is archived with the exact old evidence, never promoted",async()=>{
 let output={ok:true,source:"vocals",fingerprint:"new",events:[{start:0,end:1,midi:62}]};
 const api=setup(async()=>output);
 const previous=api.state.chart.melody;
 Object.assign(previous,{source:"vocals_lead",fingerprint:"old",voice_review:{melody_fingerprint:"old",intervals:[{start:0,end:1,role:"lead"}]}});
 const original=JSON.parse(JSON.stringify(previous));
 await api.analyzeMelody();
 const next=api.state.chart.melody;
 assert.equal(next.voice_review,undefined);
 assert.deepEqual(JSON.parse(JSON.stringify(next.previous_voice_reviews)),[{source:"vocals_lead",fingerprint:"old",events:original.events,review:original.voice_review}]);
 assert.deepEqual(previous,original);
 output={ok:true,source:"vocals",fingerprint:"newer",events:[]};
 await api.analyzeMelody();
 assert.equal(api.state.chart.melody.previous_voice_reviews.length,1);
 assert.equal(api.state.chart.melody.voice_review,undefined);
});
