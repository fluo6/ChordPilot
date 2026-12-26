const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript,plain}=require('./helpers/load-script');
const {createScore}=require('../../src/renderer/alphatab-score.js');
const alpha=require('../../src/renderer/vendor/alphatab/alphaTab.min.js');

function melody(){return loadScript('src/renderer/melody-view.js',['melodyBarNotes','melodyRhythm']);}

test('alphaTab preserves a short pickup voice inside the full written meter',()=>{
  const {melodyRhythm}=melody(),bar={start:0,pickup_beats:2,time_signature:'4/4'},notes=[{start:0,end:1,midi:60}];
  const model=melodyRhythm(notes,bar,1,{time_signature:'4/4'});
  const {score}=createScore(alpha,{kind:'melody',measures:[{bar,notes,model,start:0,end:1,chords:[]}]});
  assert.equal(score.masterBars[0].timeSignatureNumerator,4);
  assert.equal(score.masterBars[0].isAnacrusis,true);
  assert.equal(score.masterBars[0].calculateDuration(),1920);
});
const chart={time_signature:'4/4',beat_times:[0,.5,1,1.5,2,2.5,3,3.5,4],melody:{ok:true,events:[
  {start:0,end:1,midi:72},{start:1,end:1.5,midi:72},{start:1.5,end:2.5,midi:60}]}};

test('melody clips cross-bar notes but preserves attacks and source data',()=>{
  const {melodyBarNotes}=melody(),saved=JSON.stringify(chart);
  const first=melodyBarNotes(chart,{start:0},2),second=melodyBarNotes(chart,{start:2},4);
  assert.equal(first.length,3);assert.equal(first[2].continuesToNext,true);
  assert.equal(second[0].continuesFromPrevious,true);assert.equal(second[0].attack_start,1.5);
  assert.equal(JSON.stringify(chart),saved);
});

test('melody rhythm accounts for repeated notes, rests and exact measure duration',()=>{
  const {melodyBarNotes,melodyRhythm}=melody();
  const notes=melodyBarNotes(chart,{start:0},2),model=melodyRhythm(notes,{start:0},2,chart);
  assert.deepEqual([...new Set(model.events.filter(e=>e.sourceIndex!==null).map(e=>e.sourceIndex))],[0,1,2]);
  assert.equal(model.events.reduce((sum,e)=>sum+e.units,0),model.totalUnits);
  const rest=melodyRhythm([],{start:0},2,chart);
  assert.ok(rest.events.every(e=>e.sourceIndex===null));
});

test('alphaTab melody uses treble concert pitch, no TAB, and cross-bar ties',()=>{
  const {melodyBarNotes,melodyRhythm}=melody();
  const measures=[0,2].map(start=>{const bar={start},notes=melodyBarNotes(chart,bar,start+2);
    return {bar,start,end:start+2,notes,model:melodyRhythm(notes,bar,start+2,chart),chords:[]};});
  const converted=createScore(alpha,{kind:'melody',mode:'notation',key:'C',measures},{barsPerLine:2});
  const staff=converted.score.tracks[0].staves[0];
  assert.equal(staff.showTablature,false);assert.equal(staff.bars[0].clef,alpha.model.Clef.G2);
  const pitched=converted.audit.filter(e=>e.source.sourceIndex!==null);
  assert.ok(pitched.length>=4);
  for(const entry of pitched){assert.equal(entry.beat.notes[0].realValue,entry.source.midi);assert.equal(entry.beat.notes[0].displayValue,entry.source.midi);}
  assert.ok(pitched.some(e=>e.beat.notes[0].isTieDestination));
});

test('triplet melody durations survive alphaTab normalization',()=>{
  const {melodyRhythm}=melody();
  const notes=[0,1,2].map(i=>({start:i/6,end:(i+1)/6,midi:67}));
  const model=melodyRhythm(notes,{start:0},2,{time_signature:'4/4'});
  assert.ok(model.events.filter(e=>e.sourceIndex!==null).every(e=>e.triplet));
  assert.doesNotThrow(()=>createScore(alpha,{kind:'melody',mode:'notation',key:'C',measures:[{start:0,end:2,notes,model,chords:[]}]}));
});

test('a syncopated quarter stays one note instead of two tied eighths',()=>{
  const {melodyRhythm}=melody(),notes=[{start:.25,end:.75,midi:61}];
  const saved=JSON.stringify(notes),model=melodyRhythm(notes,{start:0},2,{time_signature:'4/4'});
  const pitched=model.events.filter(event=>event.sourceIndex!==null);
  assert.equal(pitched.length,1);assert.equal(pitched[0].duration,'4');
  assert.equal(pitched[0].tieToNext,false);assert.equal(JSON.stringify(notes),saved);
});

test('one release near a third of a beat does not invent triplet notes and rests',()=>{
  const {melodyRhythm}=melody();
  const model=melodyRhythm([{start:0,end:1/3,midi:61},{start:.5,end:1,midi:64}],{start:0},2,{time_signature:'4/4'});
  assert.ok(model.events.every(event=>!event.triplet));
  assert.equal(model.events.reduce((sum,event)=>sum+event.units,0),model.totalUnits);
});

test('vocal timing drift uses a consistent sixteenth grid and retains repeated attacks',()=>{
  const {melodyRhythm}=melody(),notes=[{start:0,end:.27,midi:61},{start:.27,end:.51,midi:61},{start:.51,end:.99,midi:64}];
  const model=melodyRhythm(notes,{start:0},2,{time_signature:'4/4'});
  assert.deepEqual([...new Set(model.events.filter(event=>event.sourceIndex!==null).map(event=>event.sourceIndex))],[0,1,2]);
  assert.ok(model.events.every(event=>!event.triplet&&Number(event.duration)<=16));
  assert.equal(model.events.filter(event=>event.sourceIndex!==null).length,3);
});

test('quarter-note triplets remain coherent and substantial vocal rests remain rests',()=>{
  const {melodyRhythm}=melody();
  const notes=[0,1,2].map(i=>({start:i/3,end:(i+1)/3,midi:60+i}));
  const model=melodyRhythm(notes,{start:0},2,{time_signature:'4/4'});
  const pitched=model.events.filter(event=>event.sourceIndex!==null);
  assert.equal(pitched.length,3);assert.ok(pitched.every(event=>event.triplet&&event.duration==='4'));
  assert.equal(model.events.filter(event=>event.sourceIndex===null).reduce((sum,event)=>sum+event.units,0),48);
});

test('a coherent triplet crossing a barline retains its rhythm and tied continuation',()=>{
  const {melodyBarNotes,melodyRhythm}=melody();
  const c={time_signature:'3/4',duration:3,beat_times:[0,.5,1,1.5,2,2.5,3],bars:[{start:0},{start:1.5}],
    melody:{ok:true,events:[{start:1,end:4/3,midi:60},{start:4/3,end:5/3,midi:62},{start:5/3,end:2,midi:64}]}};
  const measures=c.bars.map((bar,i)=>{const end=c.bars[i+1]?.start??c.duration,notes=melodyBarNotes(c,bar,end);
    return {bar,start:bar.start,end,notes,model:melodyRhythm(notes,bar,end,c),chords:[]};});
  for(const measure of measures)assert.ok(measure.model.events.filter(event=>event.sourceIndex!==null).every(event=>event.triplet));
  const converted=createScore(alpha,{kind:'melody',mode:'notation',key:'C',measures});
  assert.ok(converted.audit.some(entry=>entry.beat.notes[0]?.isTieDestination));
});

test('sub-grid notes are diagnosed instead of silently disappearing',()=>{
  const {melodyRhythm}=melody();
  const notes=Array.from({length:4},(_,i)=>({start:i*.001,end:(i+1)*.001,midi:60+i}));
  const model=melodyRhythm(notes,{start:0},2,{time_signature:'4/4'});
  const represented=new Set(model.events.filter(e=>e.sourceIndex!==null).map(e=>e.sourceIndex));
  for(let i=0;i<notes.length;i++)assert.ok(represented.has(i)||model.diagnostics.some(d=>d.sourceIndex===i));
});

test('display transposition follows chords while original vocal pitches stay unchanged',()=>{
  const {melodyBarNotes}=melody(),transposed={...chart,key_offset:2};
  const notes=melodyBarNotes(transposed,{start:0},2);
  assert.equal(notes[0].midi,74);assert.equal(chart.melody.events[0].midi,72);
});
test('invalid loaded melody timing cannot disappear during measure filtering',()=>{
  const {melodyBarNotes}=melody();
  const broken={melody:{events:[{start:NaN,end:1,midi:60}]}};
  assert.throws(()=>melodyBarNotes(broken,{start:0},2),/Invalid vocal note/);
  for(const events of [[{start:0,end:2,midi:60},{start:1,end:3,midi:62}],[{start:0,end:5,midi:60}]]){
    assert.throws(()=>melodyBarNotes({melody:{duration:4,events}},{start:0},2),/Invalid vocal note/);
  }
});

test('vocal events beyond chart measures have explicit coverage diagnostics',()=>{
  const {melodyCoverageDiagnostics}=loadScript('src/renderer/melody-view.js',['melodyCoverageDiagnostics']);
  const events=[{start:0,end:1,midi:60},{start:2,end:3,midi:62},{start:3,end:5,midi:64},{start:6,end:7,midi:65}];
  const issues=melodyCoverageDiagnostics({melody:{events}},.5,4);
  assert.equal(issues.length,3);
  for(const midi of [60,64,65])assert.ok(issues.some(issue=>issue.includes(`MIDI ${midi}`)));
});

test('lead-sheet notation defaults are clean and finer rhythm is optional',()=>{
  const {melodyNotationSettings}=loadScript('src/renderer/melody-view.js',['melodyNotationSettings']);
  assert.deepEqual(plain(melodyNotationSettings()),{resolution:16,cleanChords:true});
  assert.deepEqual(plain(melodyNotationSettings({resolution:32,cleanChords:false})),{resolution:32,cleanChords:false});
});

test('fine rhythm retains close attacks without changing raw events',()=>{
  const {melodyRhythm}=melody(),notes=[{start:0,end:.0625,midi:60},{start:.0625,end:.125,midi:62}];
  const saved=JSON.stringify(notes),model=melodyRhythm(notes,{start:0},2,{}, {resolution:32});
  assert.deepEqual([...new Set(model.events.filter(event=>event.sourceIndex!==null).map(event=>event.sourceIndex))],[0,1]);
  assert.equal(model.events.reduce((sum,event)=>sum+event.units,0),model.totalUnits);
  assert.equal(JSON.stringify(notes),saved);
});

test('clean lead-sheet chords consolidate equivalent labels and preserve real bass notes and alterations',()=>{
  const display=loadScript('src/renderer/bars.js',['displayChordSymbol'],{elements:{},state:{chart:{}}});
  const {melodyChordEvents}=loadScript('src/renderer/melody-view.js',['melodyChordEvents'],display);
  const events=[{start:0,end:.5,chord:'Cmaj9/C'},{start:.5,end:1,chord:'Cmaj13'},{start:1,end:1.5,chord:'Dm6/9/A'},{start:1.5,end:2,chord:'E7#9'}];
  const saved=JSON.stringify(events),clean=melodyChordEvents(events,true);
  assert.equal(clean.length,3);assert.equal(clean[0].label,'Cmaj7');assert.equal(clean[0].end,1);
  assert.equal(clean[1].label,'Dm6/A');assert.equal(clean[2].label,'E7#9');
  assert.deepEqual([...clean[0].originalChords],['Cmaj9/C','Cmaj13']);
  assert.equal(melodyChordEvents(events,false).length,4);assert.equal(JSON.stringify(events),saved);
});

test('notation quality checks request review without changing suspicious rhythms',()=>{
  const {melodyQualityDiagnostics}=loadScript('src/renderer/melody-view.js',['melodyQualityDiagnostics']);
  const model={beats:4,events:Array.from({length:5},(_,i)=>({sourceIndex:0,duration:'32',triplet:false,tieToNext:i<4}))};
  const saved=JSON.stringify(model),issues=melodyQualityDiagnostics(model,[{start:0,end:1,midi:60}]);
  assert.ok(issues.some(issue=>issue.includes('tie')));assert.ok(issues.some(issue=>issue.includes('short')));
  assert.equal(JSON.stringify(model),saved);
});

test('instrumental classifier evidence flags review without discarding quiet notes',()=>{
  const {melodyQualityDiagnostics}=loadScript('src/renderer/melody-view.js',['melodyQualityDiagnostics']);
  const notes=[{start:1,end:2,midi:60}],model={beats:4,events:[{sourceIndex:0,duration:'4'}]};
  const review={intervals:[{start:0,end:3,singing:.02,instruments:.4}]};
  assert.ok(melodyQualityDiagnostics(model,notes,review).some(issue=>issue.includes('accompaniment')));
  assert.equal(notes.length,1);assert.equal(notes[0].midi,60);
  assert.deepEqual(plain(melodyQualityDiagnostics(model,notes,{intervals:[{start:0,end:3,singing:.2,instruments:.4}]})),[]);
});

test("generated vocal estimates have an honest lead label without changing the route", () => {
  const StemManifest=require("../../src/renderer/stem-manifest");
  const make=(t)=>({tagName:t,children:[],append(...items){this.children.push(...items);},setAttribute(){}});
  const leads=[{name:"vocals_lead",path:"generated.wav",model:"Karaoke 2 estimate"},
               {name:"vocals_lead",path:"independent.wav",model:"independent registered source"},null];
  const captured=[];
  for (const stem of leads) {
    const state={chart:{stems:{ok:true,extra_stems:stem?[stem]:[]}}};
    const {melodyControls}=loadScript("src/renderer/melody-view.js",["melodyControls"],{
      document:{createElement:make,createTextNode:String},state,
      StemManifest,hasVocalStem:()=>true,analyzeMelody:(...args)=>captured.push(args)
    });
    const host=make("div");
    melodyControls(host);
    const buttons=host.children[0].children.filter(x=>x.tagName==="button");
    assert.equal(buttons[0].textContent,"Analyse Melody");
    if(stem?.model==="Karaoke 2 estimate") {
      assert.equal(buttons[1].textContent,"Analyse Lead Estimate");
      assert.match(buttons[1].title,/can contain backing voices/);
    } else if(stem) assert.equal(buttons[1].textContent,"Analyse Isolated Lead");
    else assert.equal(buttons.length,1);
    if(stem) buttons[1].onclick();
  }
  assert.deepEqual(captured,[[false,"vocals_lead"],[false,"vocals_lead"]]);
});

test('reanalysis keeps the current lead selection and labels generated estimates', () => {
  const controls = { children:[], append(...items){this.children.push(...items);}, setAttribute(){} };
  const StemManifest = require('../../src/renderer/stem-manifest');
  const state = {chart:{melody:{ok:true,source:'vocals_lead'},stems:{ok:true,extra_stems:[
    {name:'vocals_lead',path:'lead.wav',model:'Karaoke 2 estimate'}
  ]}}};
  const calls=[];
  const {melodyControls}=loadScript('src/renderer/melody-view.js',['melodyControls'],{
    document:{createElement:tagName=>({...controls,children:[],tagName}),createTextNode:String},
    state,StemManifest,hasVocalStem:()=>true,analyzeMelody:(...args)=>calls.push(args)
  });
  melodyControls(controls);
  const refresh=controls.children[0].children.find(child=>child.textContent?.startsWith('Reanalyse'));
  assert.equal(refresh.textContent,'Reanalyse Lead Estimate');
  refresh.onclick();
  assert.deepEqual(calls,[[true,'vocals_lead']]);
});

test('retimed cross-bar vocal tie is engraved from the same effective stream as reviewed MIDI',()=>{
 const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','transcriptionBasis','effectiveTranscriptionEvents','reviewedMelodyTrack']);
 const {melodyBarNotes,melodyRhythm}=loadScript('src/renderer/melody-view.js',['melodyBarNotes','melodyRhythm'],review);
 const c={duration:6,time_signature:'4/4',bars:[{start:0},{start:2},{start:4}],melody:{ok:true,events:[{start:1,end:5,midi:64},{start:5,end:5.5,midi:64}]}};
 review.setTranscriptionCorrection(c,c.bars[0],2,'melody',[{start:1.1,end:2,midi:64}]);
 const first=melodyBarNotes(c,c.bars[0],2),second=melodyBarNotes(c,c.bars[1],4),third=melodyBarNotes(c,c.bars[2],6);
 assert.equal(first[0].continuesToNext,true);
 assert.equal(second[0].continuesFromPrevious,true);
 assert.equal(second[0].continuesToNext,true);
 assert.equal(third[0].continuesFromPrevious,true);
 const measures=[first,second,third].map((notes,i)=>({bar:c.bars[i],start:i*2,end:i*2+2,notes,model:melodyRhythm(notes,c.bars[i],i*2+2,c),chords:[]}));
 const score=createScore(alpha,{kind:'melody',mode:'notation',chart:c,measures});
 const joins=score.audit.filter(a=>a.beat.notes[0]?.tieOrigin&&a.bar!==a.beat.notes[0].tieOrigin.beat.voice.bar.index);
 assert.equal(joins.length,2);
 review.setTranscriptionCorrection(c,c.bars[1],4,'melody',[]);
 assert.equal(melodyBarNotes(c,c.bars[0],2)[0].continuesToNext,false);
 assert.equal(melodyBarNotes(c,c.bars[2],6)[0].continuesFromPrevious,false);
});
test('stale reviewed melody cannot silently replace the current detected score',()=>{
 const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','effectiveTranscriptionEvents','reviewedMelodyTrack']);
 const c={duration:2,bars:[{start:0}],melody:{ok:true,fingerprint:'old',events:[{start:0,end:1,midi:60}]}};
 review.setTranscriptionCorrection(c,c.bars[0],2,'melody',[{start:0,end:1,midi:65}]);
 c.melody.fingerprint='new';
 assert.equal(review.reviewedMelodyTrack(c)[0].midi,60);
 assert.equal(c.bars[0].transcription_review.melody.events[0].midi,65);
});

test('partially overlapped vocal estimates report the displaced onset rather than implying exact lead rhythm',()=>{
 const {melodyRhythm}=loadScript('src/renderer/melody-view.js',['melodyRhythm']);
 const notes=[{start:0,end:1,midi:60},{start:.5,end:1.5,midi:64}],before=JSON.stringify(notes);
 const model=melodyRhythm(notes,{start:0},2,{time_signature:'4/4'});
 assert.ok(model.events.some(e=>e.sourceIndex===1));
 assert.ok(model.diagnostics.some(d=>d.sourceIndex===1&&/overlap/i.test(d.reason)));
 assert.equal(JSON.stringify(notes),before);
});

test('polyphonic dettato vocal streams render in melodyBarNotes while classic overlaps still throw',()=>{
 const {melodyBarNotes}=melody();
 const events=[{start:0,end:1.2,midi:64},{start:.4,end:1.0,midi:67},{start:1.0,end:1.8,midi:69}];
 const dettatoChart={time_signature:'4/4',duration:2,melody:{ok:true,model:'dettato',events}};
 const notes=melodyBarNotes(dettatoChart,{start:0},2);
 assert.equal(notes.length,3);
 assert.deepEqual(plain(notes.map(n=>n.midi)),[64,67,69]);
 assert.throws(()=>melodyBarNotes({time_signature:'4/4',duration:2,melody:{ok:true,model:'classic',events}},{start:0},2),/Invalid vocal note/);
 assert.throws(()=>melodyBarNotes({time_signature:'4/4',duration:2,melody:{ok:true,model:'dettato',events:[{start:.8,end:1.2,midi:64},{start:.4,end:1.0,midi:67}]}},{start:0},2),/Invalid vocal note/);
});
