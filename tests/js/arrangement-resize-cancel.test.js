const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
function fixture(){
 const classes=()=>{const s=new Set();return {add:x=>s.add(x),remove:x=>s.delete(x),contains:x=>s.has(x)}};
 const listeners=new Map();
 const window={innerWidth:1440,addEventListener:(n,f)=>{if(!listeners.has(n))listeners.set(n,new Set());listeners.get(n).add(f)},removeEventListener:(n,f)=>listeners.get(n)?.delete(f)};
 const handle={classList:classes(),closest:()=>({clientWidth:1200}),setAttribute(){}},body={classList:classes()},state={detailPaneWidth:320,chart:{duration:20}};
 const elements={timelineZoomInput:{},timelineViewport:{clientWidth:1000,style:{setProperty(){}}},arrangementResizeHandle:handle,editorView:{style:{getPropertyValue:()=>'320px',setProperty(){}}}};
 const {startArrangementResize}=loadScript('src/renderer/shell.js',['startArrangementResize'],{elements,state,window,document:{body},getChartDuration:()=>20,updatePlayhead(){}});
 return {state,handle,body,start:()=>startArrangementResize({button:0,pointerId:1,clientX:100,preventDefault(){}}),emit:(n,e)=>[...(listeners.get(n)||[])].forEach(f=>f(e))};
}
test('cancelled inspector resize releases all active tracking',()=>{
 const f=fixture();f.start();f.emit('pointermove',{pointerId:1,clientX:80});assert.equal(f.state.detailPaneWidth,340);
 f.emit('pointercancel',{pointerId:1});assert.equal(f.body.classList.contains('resizing-detail-pane'),false);
 f.emit('pointermove',{pointerId:1,clientX:50});assert.equal(f.state.detailPaneWidth,340);
});
test('unrelated touch pointer must not change or end active drag',()=>{
 const f=fixture();f.start();f.emit('pointermove',{pointerId:2,clientX:20});assert.equal(f.state.detailPaneWidth,320);
 f.emit('pointerup',{pointerId:2});assert.equal(f.body.classList.contains('resizing-detail-pane'),true);
 f.emit('pointermove',{pointerId:1,clientX:90});assert.equal(f.state.detailPaneWidth,330);
 f.emit('pointerup',{pointerId:1});assert.equal(f.body.classList.contains('resizing-detail-pane'),false);
});
