const test=require('node:test'),assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
for(const kind of ['bass','drums','melody','numbered'])test(`passive ${kind} resize cannot replace prepared print layout`,()=>{
 let paints=0,highlights=0;
 const chartWorkspace={printing:true};
 const api=loadScript('src/renderer/chart-layout.js',['refreshChartFollow'],{
  state:{chartRenderer:kind},chartWorkspace,elements:{chartPreview:{clientWidth:900}},
  renderChartPreview(){paints++}
 });
 api.context.updateChartPlayback=()=>{highlights++};
 api.refreshChartFollow();assert.equal(paints,0);assert.equal(highlights,0);
 chartWorkspace.printing=false;api.refreshChartFollow();assert.equal(paints,1);assert.equal(highlights,1);
});
