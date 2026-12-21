const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
test('chart Lyrics controls agree after native summary closes the disclosure',()=>{
 const source=fs.readFileSync(path.resolve(__dirname,'../../src/renderer/prototype-workspace.js'),'utf8').split('(function initializePrototypeWorkspace(){')[0];
 const context=vm.createContext({});vm.runInContext(source,context);
 const lyrics={hidden:true,open:false},button={expanded:null,setAttribute(k,v){if(k==='aria-expanded')this.expanded=v}};
 assert.equal(typeof context.toggleChartLyricsDisclosure,'function');
 context.toggleChartLyricsDisclosure(lyrics,button);
 assert.deepEqual([lyrics.hidden,lyrics.open,button.expanded],[false,true,'true']);
 // Native details close does not change hidden; aria and next toggle must recognize open state.
 lyrics.open=false;context.syncChartLyricsExpanded(lyrics,button);
 assert.equal(button.expanded,'false');
 context.toggleChartLyricsDisclosure(lyrics,button);
 assert.deepEqual([lyrics.hidden,lyrics.open,button.expanded],[false,true,'true']);
 context.toggleChartLyricsDisclosure(lyrics,button);
 assert.deepEqual([lyrics.hidden,lyrics.open,button.expanded],[true,false,'false']);
});
