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
