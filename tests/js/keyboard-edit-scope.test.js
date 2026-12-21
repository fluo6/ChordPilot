const test=require('node:test'),assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
function fixture(view,panel,mode='review'){
 const actions=[];
 const state={currentView:view,editorPanel:panel,selectedIndex:0};
 const api=loadScript('src/renderer/keyboard.js',['handleKeyboardShortcut'],{state,compactWorkspace:{mode},hasChart:()=>true,
  addBar:()=>actions.push('a'),duplicateBar:()=>actions.push('d'),splitBar:()=>actions.push('s'),deleteBar:()=>actions.push('delete')});
 return {actions,press(key,mods={}){let prevented=false;api.handleKeyboardShortcut({key,code:key, target:{tagName:'DIV'},preventDefault(){prevented=true},...mods});return prevented}};
}
const edits=['a','d','s','Delete'];
test('Control, Meta or Alt shortcuts never mutate chart',()=>{
 for(const mods of [{ctrlKey:true},{metaKey:true},{altKey:true}]){
  const f=fixture('song','analysis');for(const key of edits)assert.equal(f.press(key,mods),false);assert.deepEqual(f.actions,[]);
 }
});
test('editing shortcuts are inactive away from chart editor, and in Performance mode',()=>{
 for(const [view,panel,mode] of [['home','analysis'],['help','analysis'],['song','study'],['song','log'],['song','table','read']]){
  const f=fixture(view,panel,mode);for(const key of edits)assert.equal(f.press(key),false);assert.deepEqual(f.actions,[]);
 }
});
test('bare editing shortcuts remain active in timeline and chart editing views',()=>{
 for(const panel of ['analysis','arrange','table']){
  const f=fixture('song',panel,'edit');for(const key of edits)assert.equal(f.press(key),true);assert.deepEqual(f.actions,['a','d','s','delete']);
 }
});
