const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
test('standalone grid chart identifies the song and key/tempo, like chord chart',()=>{
 const node=()=>({children:[],append(...children){this.children.push(...children)},appendChild(child){this.append(child)}});
 const parent=node();
 const {renderMeasureGridPreview}=loadScript('src/renderer/bars.js',['renderMeasureGridPreview'],{
  state:{chart:{title:'raw',tempo:90},audio:{title:'Song title'}},document:{createElement:node},
  hasChart:()=>false,chartDisplayTitle:()=> 'Actual chart title',chartKeyText:()=> 'Ebm'
 });
 renderMeasureGridPreview(parent);
 const header=parent.children[0].children[0];
 assert.ok(header,'grid must have a standalone header even before rows');
 assert.equal(header.children[0].textContent,'Actual chart title');
 assert.equal(header.children[1].textContent,'Ebm · 90 BPM');
});
