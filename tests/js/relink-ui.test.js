const test=require('node:test');
const assert=require('node:assert/strict');
const {loadScript}=require('./helpers/load-script');
const noop=()=>{};
function fixture({audio=null,answer={url:'new-url',path:'new-path',name:'same.mp3'}}={}) {
 const chart={title:'Saved work',bars:[{chord:'C'}],stems:{ok:false}},studies=[{name:'loop'}];
 const state={audio,chart,studies,sessionPath:'saved',unlinkedSourceTime:12.5,audioPreview:null,selectedIndex:0,activeIndex:0};
 const media={src:'',currentTime:0};const errors=[];
 const api=loadScript('src/renderer/actions.js',['chooseAudio'],{
   state,elements:{audioPlayer:media,analyzeBtn:{},loadingText:{}},window:{chordPilot:{chooseAudio:async()=>answer}},
   hasChart:()=>Boolean(state.chart),beginLoading:()=>noop,resetStudyState:()=>{state.studies=[]},clearStems:noop,
   updateProjectIdentity:noop,renderMeta:noop,renderSourceInfo:noop,renderBars:noop,renderTimeline:noop,renderStems:noop,
   applyPlaybackRate:noop,openEditorPanel:noop,renderHome:noop,renderStudy:noop,updatePlayhead:noop,
   addJob:noop,setStatus:noop,showErrorDialog:(_,message)=>errors.push(message)
 });
 return {state,chart,studies,media,api,errors};
}
test('desktop stem registration follows only a relink accepted by the current project',async()=>{
 const {api,state,chart}=fixture({audio:{path:'old',exists:false}});
 chart.stems={ok:true,stems:[{name:'vocals',path:'voice.wav'}]};
 const calls=[], bridge=api.context.window.chordPilot;
 bridge.relinkStudySources=(...args)=>calls.push(args);
 bridge.chooseAudio=async()=>null;
 await api.chooseAudio();
 let answer;
 bridge.chooseAudio=()=>new Promise(resolve=>answer=resolve);
 const pending=api.chooseAudio();
 state.chart={bars:[]};
 answer({path:'stale',url:'stale'});
 await pending;
 assert.deepEqual(calls,[]);
 state.chart=chart;
 bridge.chooseAudio=async()=>({path:'restored',url:'new-url'});
 await api.chooseAudio();
 assert.deepEqual(calls,[['old','restored']]);
 await api.chooseAudio({newProject:true});
 assert.equal(calls.length,1);
});

test('toolbar chooses the missing source without deleting the loaded chart, studies, session ID or cursor',async()=>{
 for(const audio of [null,{path:'expired',exists:false}]){
  const {api,state,chart,studies,media}=fixture({audio});
  await api.chooseAudio();
  assert.equal(state.chart,chart); assert.equal(state.studies,studies);
  assert.equal(state.sessionPath,'saved');assert.equal(state.audio.exists,true);
  assert.equal(media.currentTime,12.5);assert.equal(state.unlinkedSourceTime,null);
 }
});
test('Home New Project explicitly starts fresh despite a missing-source chart',async()=>{
 const {api,state}=fixture();
 await api.chooseAudio({newProject:true});assert.equal(state.chart,null);assert.equal(state.sessionPath,null);assert.equal(state.studies.length,0);
});
test('cancelling or replacing the session while the relink dialog is open never discards either chart',async()=>{
 const {api,state,chart,studies}=fixture({answer:null});
 await api.chooseAudio();assert.equal(state.chart,chart);assert.equal(state.studies,studies);assert.equal(state.unlinkedSourceTime,12.5);
 let select;api.context.window.chordPilot.chooseAudio=()=>new Promise(resolve=>select=resolve);
 const pending=api.chooseAudio();const next={bars:[{chord:'F'}]};state.chart=next;state.audio={path:'other',url:'other'};select({path:'stale',url:'stale'});
 await pending;assert.equal(state.chart,next);assert.equal(state.audio.path,'other');
});

test("browser relink awaits registered saved stems and rechecks project identity before applying", async () => {
 const {api,state,chart}=fixture({audio:{path:"old",exists:false}});
 chart.stems={ok:true,stems:[{name:"bass",id:"fixture-bass"}]};
 let finish;
 const calls=[],bridge=api.context.window.chordPilot;
 bridge.relinkSavedStems=(session,path)=>{calls.push([session,path]);return new Promise(resolve=>finish=resolve);};
 const pending=api.chooseAudio();
 await new Promise(resolve=>setImmediate(resolve));
 assert.deepEqual(calls,[["saved","new-path"]]);
 assert.equal(state.audio.path,"old");
 const newer={title:"Other project",bars:[]};
 state.chart=newer;state.audio={path:"other",url:"other"};
 finish({linked:true});await pending;
 assert.equal(state.chart,newer);assert.equal(state.audio.path,"other");
});

test("failed source verification keeps the saved session unlinked and preserves its cursor", async () => {
  for (const message of ["The chosen recording changed while verifying. Relink again.",
    "Original audio is unavailable.", "Saved session is unavailable.", "Failed to fetch"]) {
    const hash = "a".repeat(64);
    const audio = { path: "old", exists: false, content_sha256: hash };
    const answer = { path: "new", url: "changed", content_sha256: hash };
    const { api, state, chart, media } = fixture({ audio, answer });
    chart.stems = { ok: true, stems: [{ name: "bass", id: "saved" }] };
    const notices = [];
    api.context.setStatus = text => notices.push(text);
    api.context.window.chordPilot.relinkSavedStems = async () => { throw Error(message); };
    await api.chooseAudio();
    assert.equal(state.audio, audio);
    assert.equal(state.unlinkedSourceTime, 12.5);
    assert.equal(media.src, "");
    assert.match(notices.at(-1), /could not safely relink/i);
  }
});

test("a rejected saved-stem association does not prevent a valid original recording relink", async () => {
 const {api,state,chart}=fixture({audio:{path:"old",exists:false}});
 chart.stems={ok:true,stems:[{name:"bass",id:"fixture-bass"}]};
 const logs=[];
 api.context.appendLog=line=>logs.push(line);
 api.context.window.chordPilot.relinkSavedStems=async()=>{throw new Error("The chosen recording already has a prepared take.");};
 await api.chooseAudio();
 assert.equal(state.audio.path,"new-path");
 assert.equal(state.chart,chart);
 assert.ok(logs.some(x=>/prepare stems again/i.test(x)));
});

test("relinking original audio preserves saved song metadata and musician notes",async()=>{
 const saved={path:'old',exists:false,title:'Saved title',artist:'Saved artist',album:'Saved album',genre:'Jazz',comment:'Play bridge softly',metadataSource:'manual'};
 const answer={path:'new',url:'new-url',name:'source.mp3',title:'Tag title',artist:'Tag artist',album:'Tag album',genre:'Pop',comment:'Tag comment',metadataSource:'id3'};
 const {api,state}=fixture({audio:saved,answer});
 await api.chooseAudio();
 for(const key of ['title','artist','album','genre','comment','metadataSource'])assert.equal(state.audio[key],saved[key]);
 assert.equal(state.audio.path,'new');assert.equal(state.audio.url,'new-url');
});

test("legacy relink without a saved fingerprint is not presented as a verified recording match",async()=>{
 const {api,state}=fixture({audio:{path:'old',exists:false},answer:{path:'new',url:'new-url',content_sha256:'a'.repeat(64)}});
 const notices=[];api.context.setStatus=s=>notices.push(s);
 await api.chooseAudio();assert.equal(state.audio.path,'new');
 assert.match(notices.at(-1),/verify.*timing/i);
});

test('relink preserves explicit MusicBrainz cover selection over incoming embedded art',async()=>{
 const coverUrl='https://coverartarchive.org/release/12345678-1234-1234-1234-123456789abc/front-250';
 const f=fixture({audio:{path:'old',exists:false,metadataSource:'MusicBrainz',coverUrl},answer:{path:'new',url:'new-url',coverUrl:'file:///embedded.jpg'}});
 await f.api.chooseAudio();
 assert.equal(f.state.audio.coverUrl,coverUrl);
});

test("browser relink verifies a hashed recording even when the current chart has no stems", async () => {
 const hash="b".repeat(64), audio={path:"old",exists:false,content_sha256:hash};
 const f=fixture({audio,answer:{path:"new",url:"changed",content_sha256:hash}});
 const calls=[];
 f.api.context.window.chordPilot.relinkSavedStems=async(...args)=>{
  calls.push(args); throw Error("The chosen recording changed while verifying. Relink again.");
 };
 await f.api.chooseAudio();
 assert.equal(f.state.audio,audio);
 assert.equal(f.state.unlinkedSourceTime,12.5);
 assert.equal(f.media.src,"");
 assert.equal(calls.length,1);
 assert.equal(calls[0][2]?.verifyOnly,true);
});

test("desktop relink awaits native verification and preserves the old project on a rejected selection", async()=>{
 const {api,state,chart,media}=fixture({audio:{path:"old",exists:false}});
 const bridge=api.context.window.chordPilot;
 let release,started;
 const entered=new Promise(resolve=>started=resolve);
 bridge.relinkStudySources=()=>new Promise(resolve=>{release=resolve;started();});
 const pending=api.chooseAudio();
 await entered;
 // It is still the unlinked session until native validation finishes.
 assert.equal(state.audio.path,"old");assert.equal(media.src,"");
 release(false);await pending;
 assert.equal(state.chart,chart);assert.equal(state.audio.path,"old");assert.equal(state.unlinkedSourceTime,12.5);
});

test("startProjectWithAudio resets optional engine and export selectors and markOriginalSourceUnverified refreshes bars and study",()=>{
 const xmlMode={value:'full-score'},midiTrack={value:'all-with-accompaniment'};
 const elements={
  audioPlayer:{src:'',currentTime:0,pause(){},removeAttribute(){}},analyzeBtn:{},
  chordEngineInput:{value:'sheetsage2-refined'},sheetsageGridInput:{value:'model'},
  notesEngineInput:{value:'dettato'},drumEngineInput:{value:'dettato'},lyricsEngineInput:{value:'moss-music-8b'}
 };
 const state={audio:{path:'old.wav',url:'old.wav',exists:true},chart:{bars:[{chord:'C'}]}};
 const calls=[];
 const api=loadScript('src/renderer/actions.js',['startProjectWithAudio','markOriginalSourceUnverified'],{
  state,elements,
  document:{getElementById:id=>id==='musicxmlExportMode'?xmlMode:id==='midiExportTrack'?midiTrack:null},
  syncSheetSageGridControl:()=>calls.push('syncGrid'),clearStems:noop,updateProjectIdentity:noop,applyPlaybackRate:noop,
  renderMeta:noop,renderSourceInfo:noop,renderBars:()=>calls.push('bars'),renderTimeline:noop,openEditorPanel:noop,
  renderHome:noop,renderStudy:()=>calls.push('study'),addJob:noop,setStatus:noop,updateAudioPreviewState:noop,updateButtons:()=>calls.push('buttons')
 });
 api.markOriginalSourceUnverified();
 assert.ok(calls.includes('bars')&&calls.includes('study'));
 api.startProjectWithAudio({path:'new.wav',url:'new.wav',name:'New'});
 assert.equal(elements.chordEngineInput.value,'classic');
 assert.equal(elements.sheetsageGridInput.value,'measured');
 assert.equal(elements.notesEngineInput.value,'classic');
 assert.equal(elements.drumEngineInput.value,'classic');
 assert.equal(elements.lyricsEngineInput.value,'whisper');
 assert.equal(xmlMode.value,'chords');
 assert.equal(midiTrack.value,'all');
 assert.ok(calls.includes('syncGrid'));
});
