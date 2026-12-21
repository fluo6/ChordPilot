const test=require('node:test'),assert=require('node:assert/strict'),{loadScript}=require('./helpers/load-script');
for(const [kind,expected] of [['chordpro','210mm 297mm'],['grid','1070mm 297mm']])test(`print width for ${kind}`,async()=>{
 let width='3950px';const style={textContent:''},preview={style:{setProperty(k,v){if(k==='--chart-paper-width')width=v},getPropertyValue(){return width}}};
 const api=loadScript('src/renderer/chart-layout.js',['prepareChartPrint'],{
  state:{chartRenderer:kind},elements:{chartPreview:preview},hasChart:()=>true,renderChartPreview(){},
  document:{fonts:{ready:Promise.resolve()},getElementById:()=>style},requestAnimationFrame:fn=>fn(),
 });
 api.context.finishChartLayout=()=>{};
 await api.prepareChartPrint();
 assert.match(style.textContent,new RegExp(expected));
 if(kind==='chordpro')assert.equal(width,'700px');
});
