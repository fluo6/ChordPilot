const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs');
const os=require('node:os');
const {EventEmitter}=require('node:events');
const {createChordPilotServices}=require('../../src/runtime/chordpilot-services');
test('desktop saved click calls only the new backend and preserves actionable errors',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'cp-click-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const input=path.join(root,'song.chordpilot-session.json'),output=path.join(root,'click.wav');
 fs.writeFileSync(input,'{}');
 let calls=[],failure=false;
 const services=createChordPilotServices({appRoot:root,backendScript:'backend.py',tempDir:root,
  pythonCandidates:[{command:'python1'},{command:'python2'}],spawnImpl(command,args){
    calls.push([command,args]);
    const c=new EventEmitter();c.stdout=new EventEmitter();c.stderr=new EventEmitter();c.stdin={end(){}};
    queueMicrotask(()=>{c.stdout.emit('data',Buffer.from(JSON.stringify(failure?{ok:false,error:'Choose a new WAV path'}:{ok:true,output})));c.emit('close',failure?1:0)});
    return c;
  }
 });
 await assert.rejects(services.exportSavedClick({sessionPath:input,outputPath:output,grouping:'auto'}),/grouping/i);
 assert.equal(calls.length,0);
 const payload={sessionPath:input,outputPath:output,grouping:'dotted-quarter'};
 await services.exportSavedClick(payload);
 assert.deepEqual(calls,[['python1',['backend.py','export-saved-click',input,output,'--grouping','dotted-quarter']]]);
 failure=true;
 await assert.rejects(services.exportSavedClick(payload),/Choose a new WAV path/);
 assert.equal(calls.length,2);
 assert.equal(fs.readFileSync(input,'utf8'),'{}');
});

test('saved click refuses a directory or empty session and existing destination before spawning',async t=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'cp-click-'));
 t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const input=path.join(root,'song.json'),output=path.join(root,'click.wav');
 let spawns=0;
 const services=createChordPilotServices({appRoot:root,backendScript:'backend.py',tempDir:root,pythonCandidates:[{command:'python'}],spawnImpl(){spawns++;throw Error('must not spawn');}});
 const exportClick=()=>services.exportSavedClick({sessionPath:input,outputPath:output,grouping:'saved'});
 fs.mkdirSync(input);await assert.rejects(exportClick(),/existing saved session/);fs.rmdirSync(input);
 fs.writeFileSync(input,'');await assert.rejects(exportClick(),/existing saved session/);
 fs.writeFileSync(input,'{}');fs.writeFileSync(output,'original recording');
 await assert.rejects(exportClick(),/new WAV/);assert.equal(spawns,0);
 assert.equal(fs.readFileSync(output,'utf8'),'original recording');
});
