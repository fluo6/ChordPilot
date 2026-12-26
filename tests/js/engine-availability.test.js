const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const vm=require('node:vm');
const http=require('node:http');
const {EventEmitter}=require('node:events');
const {createChordPilotServices}=require('../../src/runtime/chordpilot-services');
const {createWebApp}=require('../../src/web/app');
const {createStorage}=require('../../src/web/storage');
const {createSerialQueue,createLogBroker}=require('../../src/web/work-queue');
const {validateEngineOptions}=require('../../src/runtime/engine-options');

const flags={'sheetsage2-refined':true,chordformer:false,chordmini:true,dettato:false,'moss-music-8b':false};
const expected={ok:true,engines:flags};
const privateResult={ok:true,engines:{...flags,private_path:'C:/secret/model.exe'},runner:'private'};
function temp(t){const root=fs.mkdtempSync(path.join(os.tmpdir(),'cp-engines-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}

test('only strict grid values pass; model clock requires explicit SheetSage',()=>{
  validateEngineOptions({sheetsage_grid:'measured'});
  validateEngineOptions({chord_engine:'sheetsage2-refined',sheetsage_grid:'model'});
  for(const value of [{sheetsage_grid:'model'},{chord_engine:'chordmini',sheetsage_grid:'model'},{sheetsage_grid:'/private/executable'}])assert.throws(()=>validateEngineOptions(value),/grid|clock/i);
});

test('backend availability returns only known flags, does not expose host logs, deduplicates and rechecks',async t=>{
  let calls=0;const logs=[],root=temp(t);
  const service=createChordPilotServices({appRoot:root,tempDir:root,pythonCandidates:[{command:'/private/Python',env:{CHORDPILOT_CHORDMINI_RUNNER:'/private/executable'}}],emitLog:x=>logs.push(x),
    spawnImpl(command,args,options){
      calls++;assert.equal(args.at(-1),'engine-availability');
      assert.equal(options.env.CHORDPILOT_CHORDMINI_RUNNER,'/private/executable');
      const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin={end(){}};
      queueMicrotask(()=>{child.stderr.emit('data',Buffer.from('private configuration path /private/runner'));child.stdout.emit('data',Buffer.from(JSON.stringify(calls===1?privateResult:{...expected,engines:{...flags,chordformer:'yes'}})));child.emit('close',0);});
      return child;
    }});
  const [a,b]=await Promise.all([service.engineAvailability(),service.engineAvailability()]);
  assert.deepEqual(a,expected);assert.deepEqual(b,expected);assert.equal(calls,1);assert.deepEqual(logs,[]);
  await assert.rejects(()=>service.engineAvailability(),error=>/configuration/i.test(error.message)&&!error.message.includes('/private'));
  assert.equal(calls,2);assert.deepEqual(logs,[]);
});

test('web engine availability is uncached boolean-only and fails closed on invalid backend payload',async t=>{
 const root=temp(t),renderer=path.join(root,'renderer');fs.mkdirSync(renderer);fs.writeFileSync(path.join(renderer,'index.html'),'test');const storage=createStorage({root:path.join(root,'data')});await storage.initialize();
 const queue=createSerialQueue(),logBroker=createLogBroker();let calls=0;
 const app=createWebApp({rendererRoot:renderer,storage,queue,logBroker,services:{async engineAvailability(){calls++;return calls===1?privateResult:{ok:true,engines:{...flags,dettato:null}}}}});
 const server=http.createServer(app);await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(async()=>{logBroker.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
 const url='http://127.0.0.1:'+server.address().port+'/api/engine-availability';
 const first=await fetch(url);assert.equal(first.status,200);assert.equal(first.headers.get('cache-control'),'no-store');assert.deepEqual(await first.json(),expected);
 const invalid=await fetch(url);assert.equal(invalid.status,503);assert.match(await invalid.text(),/configuration/i);assert.equal(calls,2);
});

function setupContext(){
 const opts=values=>({options:values.map(value=>({value,textContent:value,dataset:{},disabled:false})),value:values[0]});
 const controls={chordEngineInput:opts(['classic','sheetsage2-refined','chordformer','chordmini']),notesEngineInput:opts(['classic','dettato']),drumEngineInput:opts(['classic','dettato']),lyricsEngineInput:opts(['whisper','moss-music-8b'])};
 const status={},recheck={};let requests=0;
 const context=vm.createContext({elements:controls,document:{getElementById:id=>id==='optionalEngineStatus'?status:id==='optionalEngineRecheck'?recheck:null},
   window:{chordPilot:{engineAvailability:async()=>{requests++;return requests===1?expected:{ok:true,engines:{...flags,dettato:true}}}}},
   syncPrototypeWorkspace(){},console});
 const source=fs.readFileSync(path.resolve(__dirname,'../../src/renderer/analysis-workspace.js'),'utf8').split('(function initializeAnalysisWorkspace(){')[0];vm.runInContext(source,context);
 return {context,controls,status,recheck,requests:()=>requests};
}
test('UI retains Classic, marks configured outcomes honestly, blocks unavailable active engine and rechecks',async()=>{
 const e=setupContext();
 await e.context.refreshEngineAvailability();
 assert.equal(e.requests(),1);assert.match(e.controls.chordEngineInput.options[1].textContent,/configured/i);
 assert.match(e.controls.chordEngineInput.options[2].textContent,/not configured/i);
 assert.equal(e.controls.chordEngineInput.options[2].disabled,true);
 assert.equal(e.controls.chordEngineInput.options[0].disabled,false);
 assert.equal(e.context.optionalEngineBlockReason({chord_engine:'sheetsage2-refined',sheetsage_grid:'model'}),'');
 assert.match(e.context.optionalEngineBlockReason({notes_engine:'dettato'}),/not configured/i);
 e.controls.notesEngineInput.value='dettato';
 await e.context.refreshEngineAvailability();
 assert.equal(e.controls.notesEngineInput.value,'dettato');assert.equal(e.controls.notesEngineInput.options[1].disabled,false);
 assert.equal(e.context.optionalEngineBlockReason({notes_engine:'dettato'}),'');
 assert.match(e.status.textContent,/not.*(health|model)|does not.*(health|model)/i);
 assert.match(e.context.optionalEngineBlockReason({lyrics_engine:'moss-music-8b'}),/Whisper/);
 assert.doesNotMatch(e.context.optionalEngineBlockReason({lyrics_engine:'moss-music-8b'}),/Classic/);
});

test('rechecking engine availability keeps unavailable options disabled and syncs SheetSage grid control',async()=>{
 const e=setupContext();
 let synced=0;
 e.context.syncSheetSageGridControl=()=>{synced++;};
 await e.context.refreshEngineAvailability();
 assert.equal(e.controls.chordEngineInput.options[2].disabled,true);
 assert.equal(synced,2);
 const prevDisabledDuringFetch=[];
 e.context.window.chordPilot.engineAvailability=async()=>{
  prevDisabledDuringFetch.push(e.controls.chordEngineInput.options[2].disabled);
  return expected;
 };
 await e.context.refreshEngineAvailability();
 assert.deepEqual(prevDisabledDuringFetch,[true]);
 assert.equal(synced,4);
});
