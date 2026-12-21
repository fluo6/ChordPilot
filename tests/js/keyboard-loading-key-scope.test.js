const test=require('node:test'),assert=require('node:assert/strict'),{loadScript}=require('./helpers/load-script');
function fixture(view,panel,mode='review',loadingCount=0){
 const actions=[],state={currentView:view,editorPanel:panel,selectedIndex:0,loadingCount,timelineZoom:1};
 const api=loadScript('src/renderer/keyboard.js',['handleKeyboardShortcut'],{state,compactWorkspace:{mode},hasChart:()=>true,
  duplicateBar:()=>actions.push('d'),changeKeyWithAudioPreview:fn=>{fn();return true;},changeChartKey:n=>actions.push(n),resetChartKeyToDetected:()=>actions.push('n'),setTimelineZoom:n=>actions.push('zoom:'+n)});
 return {actions,press(key){api.handleKeyboardShortcut({key,code:key,target:{tagName:'DIV'},preventDefault(){}})}};
}
test('active loading overlay prevents bare chart mutations',()=>{
 const f=fixture('song','table','edit',1);for(const k of ['d','n','+','-'])f.press(k);assert.deepEqual(f.actions,[]);
});
test('key changes cannot mutate a hidden chart or performance view',()=>{
 for(const [view,panel,mode] of [['home','analysis'],['help','analysis'],['song','study'],['song','log'],['song','table','read']]){
  const f=fixture(view,panel,mode);for(const k of ['n','+','-'])f.press(k);assert.deepEqual(f.actions,[]);
 }
});
test('explicit editing view still transposes/restores key',()=>{
 const f=fixture('song','analysis');for(const k of ['n','+','-','d'])f.press(k);assert.deepEqual(f.actions,['n',1,-1,'d']);
});
test('nested loading operations keep app frame inert until last operation finishes',()=>{
 const frame={inert:false},state={loadingCount:0},elements={loadingText:{},loadingOverlay:{classList:{add(){},remove(){}}}};
 const {beginLoading}=loadScript('src/renderer/shell.js',['beginLoading'],{state,elements,document:{querySelector:()=>frame,body:{classList:{add(){},remove(){}}}}});
 const first=beginLoading(),second=beginLoading();assert.equal(frame.inert,true);first();assert.equal(frame.inert,true);second();assert.equal(frame.inert,false);
});
