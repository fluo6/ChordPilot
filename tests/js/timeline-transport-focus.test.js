const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
test('pointer selection hands Space back to transport; keyboard activation retains button focus',()=>{
 let count=0; const opts=[];
 const {focusTimelineTransport}=loadScript('src/renderer/timeline.js',['focusTimelineTransport'],{elements:{timelineViewport:{focus(o){count++;opts.push(o.preventScroll);}}}});
 focusTimelineTransport({detail:0}); assert.equal(count,0);
 focusTimelineTransport({detail:1}); assert.equal(count,1);assert.deepEqual(opts,[true]);
});
