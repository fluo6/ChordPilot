'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

const renderer=fs.readFileSync(path.resolve(__dirname,'../../src/renderer/renderer.js'),'utf8');
const startup=renderer.slice(renderer.indexOf('function loadBuildInfo()'),
  renderer.indexOf('window.chordPilot.onBackendLog((message) =>',renderer.indexOf('function loadBuildInfo()')));
assert.ok(startup.includes('function checkInitialQueueState()'));

function callsOn(protocol){
  const calls=[];
  vm.runInNewContext(startup,{
    location:{protocol},
    fetch:(resource)=>{calls.push(resource);return Promise.resolve({ok:false});}
  });
  return calls;
}

test('packaged file renderer never probes web API endpoints',()=>{
  assert.deepEqual(callsOn('file:'),[]);
});

test('HTTP and HTTPS web builds still query version and active analysis',()=>{
  for(const protocol of ['http:','https:']){
    assert.deepEqual(callsOn(protocol),['/api/version','/api/health']);
  }
});
test('opening the packaged app never loads decorative help logos from third-party CDNs',()=>{
 const html=fs.readFileSync(path.resolve(__dirname,'../../src/renderer/index.html'),'utf8');
 assert.deepEqual([...html.matchAll(/<img\b[^>]*\bsrc=["'](https?:[^"']+)/ig)].map(m=>m[1]),[]);
 assert.match(html,/href="https:\/\/www\.electronjs\.org\//);
});
