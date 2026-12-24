const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');

function exporter(web=false,fail=false){
  const calls=[];
  const chart={title:'Score',bars:[{start:0,chord:'C'}]};
  const {exportChart}=loadScript('src/renderer/actions.js',['exportChart'],{
    state:{chart},hasChart:()=>true,syncMetaToState:()=>calls.push('sync'),
    prepareChartPrint:async()=>{calls.push('layout');if(fail)throw new Error('layout failed')},
    beginLoading:()=>()=>calls.push('finished'),setStatus(){},showErrorDialog:(_title,message)=>calls.push(message),
    window:{print:()=>calls.push('print'),chordPilot:{isWebRuntime:web,exportChart:async(value,format)=>{assert.equal(value,chart);calls.push(format);return {ok:true}}}}
  });
  return {exportChart,calls};
}
test('desktop PDF uses the prepared visible chart layout before export',async()=>{
  const env=exporter();await env.exportChart('pdf');
  assert.deepEqual(env.calls,['sync','layout','pdf','finished']);
});
test('browser PDF opens the native print flow with the same prepared layout',async()=>{
  const env=exporter(true);await env.exportChart('pdf');
  assert.deepEqual(env.calls,['sync','layout','print','finished']);
});
test('PDF layout failure is reported and clears the loading state',async()=>{
  const env=exporter(false,true);await env.exportChart('pdf');
  assert.deepEqual(env.calls,['sync','layout','layout failed','finished']);
});

test('a delayed PDF preparation cannot print the replacement song',async()=>{
  const calls=[],state={chart:{title:'Old'}};let finish;
  const {exportChart}=loadScript('src/renderer/actions.js',['exportChart'],{
    state,hasChart:()=>true,syncMetaToState(){},prepareChartPrint:()=>new Promise(resolve=>finish=resolve),
    beginLoading:()=>()=>calls.push('done'),setStatus:v=>calls.push(v),showErrorDialog:()=>calls.push('error'),
    window:{print:()=>calls.push('print'),chordPilot:{isWebRuntime:true}}
  });
  const running=exportChart('pdf');state.chart={title:'New'};finish();await running;
  assert.equal(calls.includes('print'),false);
  assert.ok(!calls.includes('Print dialog closed'));
  assert.equal(calls.at(-1),'done');
});

test('late export error belongs to the old song and must not show an error dialog over the replacement',async()=>{
  const calls=[],state={chart:{title:'Old'}};let fail;
  const {exportChart}=loadScript('src/renderer/actions.js',['exportChart'],{
    state,hasChart:()=>true,syncMetaToState(){},beginLoading:()=>()=>calls.push('done'),
    setStatus:v=>calls.push(v),showErrorDialog:()=>calls.push('error'),
    window:{chordPilot:{exportChart:(chart)=>{assert.equal(chart.title,'Old');return new Promise((_,reject)=>fail=reject)}}}
  });
  const running=exportChart('csv');state.chart={title:'New'};fail(Error('old export failed'));await running;
  assert.equal(calls.includes('error'),false);assert.ok(!calls.includes('old export failed'));
  assert.equal(calls.at(-1),'done');
});

test('audio track export ignores late web format selection or completion after switching songs',async()=>{
  const calls=[],state={chart:{title:'Old'},audio:{path:'old.wav'},sessionPath:'old.json'};
  let closeDialog,failExport;
  const dialog={open:false,returnValue:'cancel',showModal(){},addEventListener(_e,cb){closeDialog=cb;}};
  const {exportAudioTrack}=loadScript('src/renderer/actions.js',['exportAudioTrack'],{
    state,beginLoading:()=>()=>calls.push('done'),setStatus:v=>calls.push(v),showErrorDialog:()=>calls.push('error'),
    document:{getElementById:id=>id==='webAudioExportDialog'?dialog:id==='webAudioExportFormat'?{value:'wav'}:{textContent:''}},
    window:{chordPilot:{isWebRuntime:true,exportAudioTrack:()=>{calls.push('export');return Promise.resolve({format:'wav'});}}}
  });
  const pendingDialog=exportAudioTrack({path:'old-bass.wav',label:'Bass'});
  state.chart={title:'New'};dialog.returnValue='export';closeDialog();await pendingDialog;
  assert.deepEqual(calls,[]);

  const desktopCalls=[],desktopState={chart:{title:'Old'},audio:{path:'old.wav'},sessionPath:'old.json'};
  const desktop=loadScript('src/renderer/actions.js',['exportAudioTrack'],{
    state:desktopState,beginLoading:()=>()=>desktopCalls.push('done'),setStatus:v=>desktopCalls.push(v),showErrorDialog:()=>desktopCalls.push('error'),
    window:{chordPilot:{isWebRuntime:false,exportAudioTrack:()=>new Promise((_res,rej)=>{failExport=rej;})}}
  });
  const running=desktop.exportAudioTrack({path:'old-bass.wav',label:'Bass'});
  desktopState.chart={title:'New'};failExport(Error('old audio failed'));await running;
  assert.equal(desktopCalls.includes('error'),false);assert.ok(!desktopCalls.includes('old audio failed'));
  assert.equal(desktopCalls.at(-1),'done');
});

test('a second PDF request supersedes the first and owns printing cleanup',async()=>{
 const state={chart:{title:'Same project'},chartRenderer:'table'},wait=[],calls=[],mirrors=[];
 const window={chordPilot:{isWebRuntime:false,exportChart:async(_,format,token)=>{calls.push(['native',token,window.chordPilotPrintScope?.(token)]);return {ok:true}}}};
 const {exportChart}=loadScript('src/renderer/actions.js',['exportChart'],{state,hasChart:()=>true,syncMetaToState(){},
   prepareChartPrint:()=>new Promise(resolve=>wait.push(resolve)),beginLoading:()=>()=>{},setStatus(){},showErrorDialog(){},
   setCompactChartPrinting:v=>calls.push(['printing',v]),setTablePrintValues:v=>mirrors.push(v),window});
 const first=exportChart('pdf'),second=exportChart('pdf');
 wait[0]();await first;assert.deepEqual(calls,[]);assert.deepEqual(mirrors,[]);
 wait[1]();await second;assert.equal(calls.length,2);assert.equal(calls[0][0],'native');assert.equal(typeof calls[0][1],'string');assert.equal(calls[0][2],true);assert.deepEqual(calls[1],['printing',false]);
 assert.equal(window.chordPilotPrintScope?.(calls[0][1])??false,false);
 assert.deepEqual(mirrors,[false]);
});

test('late native afterprint cannot reset a superseding export layout',()=>{
  const handlers={}, rafs=[];
  const fakeEl=()=>({value:'',disabled:false,dataset:{},style:{setProperty(){}},
    children:[],setAttribute(){},removeAttribute(){},addEventListener(){}});
  const window={addEventListener:(name,fn)=>{handlers[name]=fn;}};
  let mirrorsCleared=0;
  const api=loadScript('src/renderer/chart-workspace.js',['setCompactChartPrinting','chartWorkspace'],{
    state:{chartRenderer:'table',selectedIndex:0},
    elements:{chartPreview:fakeEl(),editorView:fakeEl()},
    window,document:{querySelectorAll:()=>[],getElementById:()=>fakeEl()},
    localStorage:{getItem:()=>null},renderChartReasonPane(){},
    setTablePrintValues:active=>{if(!active)mirrorsCleared++;},
    requestAnimationFrame:fn=>{rafs.push(fn);return rafs.length;},cancelAnimationFrame(){},
  });
  // Export A finishes Chromium's printToPDF after B has taken ownership of
  // the prepared layout. Its browser afterprint has no request token.
  api.setCompactChartPrinting(true);
  window.chordPilotPrintScope=token=>token==='request-B';
  handlers.afterprint();
  assert.equal(api.chartWorkspace.printing,true);
  assert.equal(rafs.length,0);
  assert.equal(mirrorsCleared,0);
  // B's own finally releases managed printing once it finishes/cancels.
  delete window.chordPilotPrintScope;
  api.setCompactChartPrinting(false);
  assert.equal(api.chartWorkspace.printing,false);
  assert.equal(rafs.length,1);
  handlers.afterprint();
  assert.equal(mirrorsCleared,1);
});
