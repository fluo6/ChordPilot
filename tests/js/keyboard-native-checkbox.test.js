const test=require('node:test'),assert=require('node:assert/strict'),{loadScript}=require('./helpers/load-script');
for(const type of ['checkbox','radio','range'])test(`Space respects native ${type} behavior`,()=>{
 let plays=0,prevented=false;
 const {handleKeyboardShortcut}=loadScript('src/renderer/keyboard.js',['handleKeyboardShortcut'],{
  state:{currentView:'song',editorPanel:'analysis'},elements:{audioPlayer:{src:'local.wav',paused:true,play(){plays++;return Promise.resolve()}}},setStatus(){}
 });
 handleKeyboardShortcut({key:' ',code:'Space',target:{tagName:'INPUT',type},preventDefault(){prevented=true}});
 assert.equal(prevented,type==='range');assert.equal(plays,type==='range'?1:0);
});

test('keyboard-focused native controls can activate with Space while pointer focus keeps transport shortcut',()=>{
 const {isSpaceTypingTarget}=loadScript('src/renderer/keyboard.js',['isSpaceTypingTarget']);
 for(const tagName of ['BUTTON','SELECT','SUMMARY']) {
  assert.equal(isSpaceTypingTarget({tagName,matches:sel=>sel===':focus-visible'}),true,tagName);
  assert.equal(isSpaceTypingTarget({tagName,matches:()=>false}),false,tagName);
 }
 assert.equal(isSpaceTypingTarget({tagName:'INPUT',type:'submit',matches:()=>true}),true);
});
