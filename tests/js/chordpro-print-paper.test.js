const test=require('node:test'),assert=require('node:assert/strict'),{loadScript}=require('./helpers/load-script');
for(const [kind,expected] of [['chordpro','210mm 297mm'],['grid','1070mm 297mm'],['table','297mm 210mm']])test(`print width for ${kind}`,async()=>{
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

test("table print retains full labels, repeats and multiline edits without modifying controls", () => {
  const values = [["Unclassified"], ["start", "3"], ["第一行\nSecond line <&>"], [], [""]];
  const cells = values.map(row => {
    const fields = row.map(value => ({value}));
    return {dataset:{}, querySelectorAll:() => fields};
  });
  const state = {chartRenderer:"table"};
  const {setTablePrintValues} = loadScript("src/renderer/chart-layout.js", ["setTablePrintValues"], {
    state, elements:{barsBody:{querySelectorAll:() => cells}}
  });
  setTablePrintValues(true);
  assert.deepEqual(cells.map(c => c.dataset.printValue), ["Unclassified", "start\n3", "第一行\nSecond line <&>", undefined, ""]);
  state.chartRenderer = "grid";
  setTablePrintValues(false);
  setTablePrintValues(true);
  assert.ok(cells.every(c => !("printValue" in c.dataset)));
  assert.deepEqual(cells.map(c => c.querySelectorAll().map(field => field.value)), values);
});

test("unavailable transcription previews cannot be exported as misleading placeholder PDFs",async()=>{
 for(const kind of ['melody','numbered','drums']){
  let printed=0,rendered=0;
  const api=loadScript('src/renderer/chart-layout.js',['prepareChartPrint'],{
   state:{chartRenderer:kind,chart:{bars:[{}]}},elements:{chartPreview:{clientWidth:800,style:{getPropertyValue:()=>'',setProperty(){}}}},hasChart:()=>true,
   document:{fonts:{ready:Promise.resolve()},getElementById:()=>({})},requestAnimationFrame:fn=>fn(),
   renderChartPreview(){rendered++},setCompactChartPrinting(){printed++}
  });
  api.context.finishChartLayout=()=>{};
  await assert.rejects(api.prepareChartPrint(),/analyse (melody|drums)/i);
  assert.equal(printed,0);assert.equal(rendered,0);
 }
});
