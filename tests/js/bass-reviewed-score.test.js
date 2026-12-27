const test=require('node:test'),assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
const BassTuning=require('../../src/renderer/bass-tuning.js');
const review=loadScript('src/renderer/transcription-review.js',['setTranscriptionCorrection','hasReviewedBassEvents','reviewedBassTrack','effectiveTranscriptionEvents','transcriptionBasis']);
const grid=loadScript('src/renderer/bass-view.js',['bassChartNotes','bassRhythm'],{...review,BassTuning});
const alpha=require('../../src/renderer/vendor/alphatab/alphaTab.min.js');
const {createScore}=require('../../src/renderer/alphatab-score.js');
const {midiExportData}=loadScript('src/renderer/actions.js',['midiExportData'],review);
function fixture(){return {duration:4,time_signature:'4/4',tempo:120,bars:[
 {number:1,start:0,bass_events:[{start:1,end:2,attack_start:1,midi:40,confidence:1}]},
 {number:2,start:2,bass_events:[{start:2,end:3,attack_start:1,midi:40,confidence:1}]}]};}
function read(chart,strings){
 const notes=grid.bassChartNotes(chart,strings);const measures=chart.bars.map((bar,i)=>{const end=chart.bars[i+1]?.start??chart.duration;return {bar,number:bar.number,start:bar.start,end,notes:notes[i],model:grid.bassRhythm(notes[i],bar,end,chart),chords:[]};});
 const score=createScore(alpha,{kind:'bass',chart,strings,mode:'both',measures});
 return {notes,ties:score.audit.filter(a=>a.beat.notes[0]?.tieOrigin&&a.bar!==a.beat.notes[0].tieOrigin.beat.voice.bar.index).length};
}
for(const strings of [4,5]){
 test('reviewed onset retains the original cross-bar sustain in score and MIDI on '+strings+' strings',()=>{
 const chart=fixture(),raw=JSON.stringify(chart.bars.map(b=>b.bass_events));
 review.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:1.1,end:2,midi:40}]);
 const {notes,ties}=read(chart,strings);assert.equal(ties,1);assert.equal(notes[0][0].start,1.1);
 assert.equal(midiExportData(chart,'bass-reviewed').bars[0].bass_events[0].attack_start,1);
 assert.equal(raw,JSON.stringify(chart.bars.map(b=>b.bass_events)));
 });
 test('a reviewed gap below grid precision is not engraved as a sustain on '+strings+' strings',()=>{
 const chart=fixture();review.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:1,end:1.997,midi:40}]);
 const {notes,ties}=read(chart,strings);assert.equal(notes[0][0].end,1.997);assert.equal(ties,0);
 assert.equal(midiExportData(chart,'bass-reviewed').bars[0].bass_events[0].reviewed_end,true);
 });
 test('a moved release at the far edge leaves an unrelated raw rounding join alone on '+strings+' strings',()=>{
 const chart=fixture();chart.bars[0].bass_events[0].end=1.9995;
 review.setTranscriptionCorrection(chart,chart.bars[1],4,'bass',[{start:2,end:2.8,midi:40}]);
 assert.equal(read(chart,strings).ties,1);
 });
 test('an independent same-pitch attack at the barline stays separate on '+strings+' strings',()=>{
 const chart=fixture();chart.bars[1].bass_events[0].attack_start=2;
 review.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:1.1,end:2,midi:40}]);
 assert.equal(read(chart,strings).ties,0);
 });
}

function withinBar(firstEnd,secondStart) {
 return {duration:2,time_signature:'4/4',tempo:120,bars:[{number:1,start:0,bass_events:[
  {start:0,end:firstEnd,midi:40,attack_start:0,confidence:1},
  {start:secondStart,end:.9,midi:43,attack_start:secondStart,confidence:1}
 ]}]};
}
function writtenGap(chart,strings){
 const bar=chart.bars[0],notes=grid.bassChartNotes(chart,strings)[0],model=grid.bassRhythm(notes,bar,chart.duration,chart);
 const fixture={kind:'bass',chart,strings,mode:'both',measures:[{bar,number:1,start:0,end:chart.duration,notes,model,chords:[]}]};
 const score=createScore(alpha,fixture),{tickToTime}=require('../../src/renderer/alphatab-score.js');
 return score.audit.filter(a=>a.source.sourceIndex===null).map(a=>[tickToTime(fixture,a.beat.absolutePlaybackStart),tickToTime(fixture,a.beat.absolutePlaybackStart+a.beat.playbackDuration)]);
}
for(const strings of [4,5]){
 test('a representable rest from a reviewed release is not filled by score articulation smoothing on '+strings+' strings',()=>{
  const chart=withinBar(.34,.34),raw=JSON.stringify(chart.bars[0].bass_events);
  review.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:0,end:.30,midi:40},{start:.34,end:.9,midi:43}]);
  const exported=midiExportData(chart,'bass-reviewed').bars[0].bass_events;
  assert.equal(exported[0].end,.30);assert.equal(exported[0].reviewed_end,true);assert.equal(exported[1].start,.34);
  assert.ok(writtenGap(chart,strings).some(([a,b])=>Math.abs(a-.25)<1e-6&&Math.abs(b-.375)<1e-6),'score has no representable rest from the corrected release');
  assert.equal(JSON.stringify(chart.bars[0].bass_events),raw);
 });
 test('a representable rest from a reviewed next onset is not filled by score articulation smoothing on '+strings+' strings',()=>{
  const chart=withinBar(.30,.30);
  review.setTranscriptionCorrection(chart,chart.bars[0],2,'bass',[{start:0,end:.30,midi:40},{start:.34,end:.9,midi:43}]);
  const exported=midiExportData(chart,'bass-reviewed').bars[0].bass_events;
  assert.equal(exported[0].end,.30);assert.equal(exported[1].start,.34);assert.equal(exported[1].reviewed_start,true);
  assert.ok(writtenGap(chart,strings).some(([a,b])=>Math.abs(a-.25)<1e-6&&Math.abs(b-.375)<1e-6),'score has no representable rest from the corrected onset');
 });
 test('unchanged automatic articulation gaps still smooth on '+strings+' strings',()=>{
  const chart=withinBar(.30,.34);
  assert.equal(writtenGap(chart,strings).some(([a,b])=>Math.abs(a-.25)<1e-6&&Math.abs(b-.375)<1e-6),false);
 });
}

test('reviewed deletion of imported unsplit cross-bar tail clips the earlier owner for score and edited MIDI',()=>{
 const chart=fixture();chart.bars[0].bass_events[0].end=3;delete chart.bars[1].bass_events;
 const raw=JSON.stringify(chart.bars.map(b=>b.bass_events));const second=chart.bars[1];
 assert.deepEqual(JSON.parse(JSON.stringify(review.effectiveTranscriptionEvents(chart,second,4,'bass'))).map(x=>[x.start,x.end]),[[2,3]]);
 review.setTranscriptionCorrection(chart,second,4,'bass',[]);
 const edited=midiExportData(chart,'bass-reviewed');
 assert.equal(edited.bars[0].bass_events[0].end,2);assert.equal(edited.bars[1].bass_events.length,0);
 assert.equal(read(chart,4).notes[1].length,0);
 assert.equal(midiExportData(chart,'bass').bars[0].bass_events[0].end,3);
 assert.equal(raw,JSON.stringify(chart.bars.map(b=>b.bass_events)));
 chart.bars[0].bass_events[0].end=2.5;
 assert.throws(()=>midiExportData(chart,'bass-reviewed'),/stale bass edit/i);
});

test('reviewed shortening of unsplit bass tail retains one attack on the unchanged preceding span',()=>{
 const chart=fixture();chart.bars[0].bass_events[0].end=3;chart.bars[1].bass_events=[];
 review.setTranscriptionCorrection(chart,chart.bars[1],4,'bass',[{start:2,end:2.75,midi:40}]);
 const edited=midiExportData(chart,'bass-reviewed');
 assert.equal(edited.bars[0].bass_events[0].end,2);assert.equal(edited.bars[1].bass_events[0].attack_start,1);
 const result=read(chart,4);assert.equal(result.ties,1);assert.equal(result.notes[1][0].end,2.75);
});

test('reviewed bass preserves pre-grid and post-grid portions of one unsplit imported sustain',()=>{
 const chart=fixture();chart.bars[0].start=.5;chart.bars[0].bass_events=[{start:0,end:4.5,midi:40,attack_start:0}];chart.bars[1].bass_events=[];
 review.setTranscriptionCorrection(chart,chart.bars[1],4,'bass',[{start:2,end:3,midi:40}]);
 const edited=midiExportData(chart,'bass-reviewed').bars.flatMap(x=>x.bass_events);
 assert.ok(edited.some(n=>n.start===0&&n.end===.5));
 assert.ok(edited.some(n=>n.start===4&&n.end===4.5));
 assert.equal(edited.find(n=>n.start===2).end,3);
});

test('auto score uses the smallest tuning that can actually finger a whole overlapping phrase',()=>{
 const scores=require('../../src/renderer/alphatab-score.js');
 // Exercise the actual full-score fixture builder, without changing the manual detail setting.
 const capture=notes=>{
   const chart={duration:4,bars:[{start:0,bass_events:notes},{start:2,bass_events:[]}]};
   const before=JSON.stringify(chart), old=new Map();
   const deps={state:{chart,bassStrings:4,bassNotationMode:'both'},barEndTime:i=>i?4:2,
     bassChartNotes:grid.bassChartNotes,bassRhythm:grid.bassRhythm,chordEventsForBar:()=>[],chartKeyText:()=>''};
   for(const [key,value] of Object.entries(deps)){old.set(key,Object.getOwnPropertyDescriptor(global,key));global[key]=value;}
   try{
     const f=scores.buildFixture('bass'),s=scores.createScore(alpha,f);
     assert.equal(JSON.stringify(chart),before);assert.equal(global.state.bassStrings,4);
     return {strings:f.strings,mode:s.effectiveMode,positions:f.measures[0].notes.map(n=>n.position?.string)};
   }finally{for(const [key,d] of old)if(d)Object.defineProperty(global,key,d);else delete global[key];}
 };
 const attack=(midi,start=0,end=1)=>({midi,start,end,attack_start:start});
 const chord=capture([attack(28),attack(29)]);
 assert.equal(chord.strings,5);assert.equal(chord.mode,'both');assert.equal(new Set(chord.positions).size,2);
 assert.equal(capture([attack(28),attack(29,1,2)]).strings,4,'no overlapping string demand');
 assert.equal(capture([attack(28),attack(33)]).strings,4,'both notes fit on four');
 assert.equal(capture([attack(28),attack(29),attack(30)]).strings,4,'no wider tuning resolves the whole chord');
 assert.equal(capture([attack(20),attack(28)]).strings,4,'out-of-range note cannot promote an instrument');
 assert.equal(capture([attack(68),attack(29,1,2)]).strings,6,'preserve prior upper-register inference');
 assert.equal(capture([attack(65),attack(66)]).strings,6,'fifth low B cannot free the high G string; high C can');
});

test('finished alphaTab score retains the written minor mode through native serialization',()=>{
 const chart=fixture(),notes=grid.bassChartNotes(chart,4),measures=chart.bars.map((bar,i)=>{
   const end=chart.bars[i+1]?.start??chart.duration;return {bar,number:i+1,notes:notes[i],chords:[],model:grid.bassRhythm(notes[i],bar,end,chart)};
 });
 const render=(key,kind)=>createScore(alpha,{kind,key,chart,strings:4,mode:'both',
   measures:kind==='bass'?measures:measures.map(m=>({...m,model:{...m.model,events:m.model.events.map(e=>({...e,position:null}))}}))}).score;
 const exp=new alpha.exporter.AlphaTexExporter();
 for(const kind of ['bass','melody']){
  for(const [key,expected] of [['Dm','dminor'],['Am','aminor'],['Ebm','ebminor'],['F#m','f#minor'],['F','f'],['C','c']]){
   const s=render(key,kind);
   assert.equal(s.tracks[0].staves[0].bars[0].keySignatureType,key.endsWith('m')?alpha.model.KeySignatureType.Minor:alpha.model.KeySignatureType.Major);
   assert.equal(exp.exportToString(s).match(/\\ks\s+([^\s]+)/)?.[1],expected);
  }
 }
});
