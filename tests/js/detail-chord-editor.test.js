const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScript } = require('./helpers/load-script');

test('pencil editing opens and focuses the inline field and closes back to notation', () => {
  let focused = false, selected = false, expanded;
  const input = { disabled: false, hidden: true, focus() { focused = true; }, select() { selected = true; } };
  const display = { hidden: false };
  const { setDetailChordEditing } = loadScript('src/renderer/bars.js', ['setDetailChordEditing'], {
    state: { selectedIndex: 2, selectedChordEventIndex: 1 },
    elements: { detailChordInput: input, detailChordDisplay: display, detailChordEditBtn: { setAttribute(_name, value) { expanded = value; } } }
  });
  setDetailChordEditing(true);
  assert.equal(input.hidden, false);
  assert.equal(display.hidden, true);
  assert.equal(input._editTarget, '2:1');
  assert.ok(focused && selected);
  assert.equal(expanded, 'true');
  setDetailChordEditing(false);
  assert.equal(input.hidden, true);
  assert.equal(display.hidden, false);
  assert.equal(expanded, 'false');
  input.disabled = true;
  setDetailChordEditing(true);
  assert.equal(input.hidden, true);
});

function boundField(field='chord',eventType='change') {
 const state={chart:{bars:[{chord:'C'},{chord:'G'}]},selectedIndex:0,selectedChordEventIndex:0};
 const listeners=new Map(),edits=[];
 const input={tagName:'INPUT',value:'C',addEventListener(type,fn){const list=listeners.get(type)||[];list.push(fn);listeners.set(type,list);},
  emit(type){for(const fn of listeners.get(type)||[])fn({});},blur(){this.emit(eventType);this.emit('blur');}};
 const api=loadScript('src/renderer/bars.js',['bindDetailField','handleDetailChordKey','detailEditOwnerCurrent'],{
  state,elements:{detailChordInput:input},getSelectedBar:()=>state.chart.bars[state.selectedIndex],renderBars(){},
 });
 api.context.updateSelectedBarFromDetail=(...x)=>edits.push(x);
 api.bindDetailField(input,field,eventType);
 input.emit('focus');
 return {state,input,api,edits};
}
test('Escape cancels chord draft; Enter during IME composition leaves it open',()=>{
 const f=boundField();f.input.value='Dm';let prevented=0;
 f.api.handleDetailChordKey({key:'Enter',isComposing:true,preventDefault(){prevented++;}});
 assert.equal(prevented,0);assert.deepEqual(f.edits,[]);
 f.api.handleDetailChordKey({key:'Escape',preventDefault(){prevented++;}});
 assert.equal(prevented,1);assert.equal(f.input.value,'C');assert.deepEqual(f.edits,[]);
 f.input.emit('focus');f.input.value='G7';
 f.api.handleDetailChordKey({key:'Enter',preventDefault(){prevented++;}});
 assert.deepEqual(f.edits,[['chord','G7']]);
});
for(const field of ['chord','lyrics','start','notes'])test(`stale focused ${field} never commits to a replacement bar with the same index`,()=>{
 const f=boundField(field,field==='lyrics'||field==='notes'?'input':'change');
 f.input.value='old draft';
 f.state.chart={bars:[{chord:'F'}]};
 assert.equal(f.api.detailEditOwnerCurrent(f.input),false);
 f.input.blur();assert.deepEqual(f.edits,[]);
 f.input.emit('focus');f.input.value='new edit';f.input.blur();
 assert.deepEqual(f.edits,[[field,'new edit']]);
});
