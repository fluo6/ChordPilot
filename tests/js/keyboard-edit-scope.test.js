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

test('open dialogs own all keys, including transport and chart editing shortcuts',()=>{
 const f=fixture('song','analysis');
 const modalTarget={tagName:'BUTTON',closest:selector=>selector==='dialog[open]'?{}:null};
 for(const key of edits)assert.equal(f.press(key,{target:modalTarget}),false);
 assert.deepEqual(f.actions,[]);
 let plays=0;
 const {handleKeyboardShortcut}=loadScript('src/renderer/keyboard.js',['handleKeyboardShortcut'],{
  state:{currentView:'song',editorPanel:'analysis'},elements:{audioPlayer:{src:'song.wav',paused:true,play(){plays++;return Promise.resolve();}}},setStatus(){}
 });
 let prevented=false;handleKeyboardShortcut({key:' ',code:'Space',target:modalTarget,preventDefault(){prevented=true;}});
 assert.equal(plays,0);assert.equal(prevented,false);
});

test('tooltips never replace a visible button or labelled input accessible name',()=>{
 const {tooltipTargetFrom}=loadScript('src/renderer/shell.js',['tooltipTargetFrom']);
 const make=(tagName,text,initial={})=>{
  const attributes={title:'Detailed help',...initial};
  const target={tagName,textContent:text,dataset:{},getAttribute:k=>attributes[k],setAttribute(k,v){attributes[k]=v;},removeAttribute(k){delete attributes[k];}};
  target.closest=()=>target;return {target,attributes};
 };
 const button=make('BUTTON','Relink Audio');tooltipTargetFrom(button.target);
 assert.equal(button.attributes['aria-label'],undefined);assert.equal(button.target.dataset.tooltip,'Detailed help');
 const input=make('INPUT','');tooltipTargetFrom(input.target);assert.equal(input.attributes['aria-label'],undefined);
 const icon=make('BUTTON','');tooltipTargetFrom(icon.target);assert.equal(icon.attributes['aria-label'],'Detailed help');
 const explicit=make('BUTTON','',{'aria-label':'Original label'});tooltipTargetFrom(explicit.target);assert.equal(explicit.attributes['aria-label'],'Original label');
});

test('editable table inputs accept an explicit accessible label independent of tooltips',()=>{
 const node={value:'',addEventListener(){},setAttribute(k,v){this[k]=v;}};
 const {createInput,createTextarea}=loadScript('src/renderer/shell.js',['createInput','createTextarea'],{document:{createElement:()=>({...node})}});
 assert.equal(createInput('C',()=>{},'table-chord-input','Bar 2 chord')['aria-label'],'Bar 2 chord');
 assert.equal(createTextarea('words',()=>{},'lyrics-table-input','Bar 2 lyrics')['aria-label'],'Bar 2 lyrics');
});
