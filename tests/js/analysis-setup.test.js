const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '../..');
const renderer = process.env.SETUP_BASELINE_DIR || path.join(root, 'src/renderer');
const read = name => fs.readFileSync(path.join(renderer, name), 'utf8');

function environment(targets = ['chords'], fresh = false) {
  const nodes = new Map();
  let active;
  const node = id => {
    if (!nodes.has(id)) nodes.set(id, {
      hidden: id === 'analysisSettingsDock', attrs: {}, value: '', checked: false,
      classList: {toggle() {}}, isConnected: true, getClientRects: () => [1],
      setAttribute(key, value) {this.attrs[key] = value;},
      focus() {active = this;}
    });
    return nodes.get(id);
  };
  const state = {audio: {path: 'original.wav', name: 'Original', exists: true},
    chart: fresh ? null : {bars: [{chord: 'C'}], stems: {ok: true, stems: [
      {name: 'drums', path: 'drums.wav'}, {name: 'vocals', path: 'vocals.wav'}]}},
    jobs: [], currentView: 'song', editorPanel: 'analysis', selectedIndex: 0};
  const calls = [], panels = [], errors = [];
  const stop = name => async (...args) => {calls.push({name, args});throw Error('QA stop before processing');};
  const elements = {analysisModeInput: {value: 'fast'}, lyricsEnabledInput: {checked: targets.includes('lyrics')},
    loadingText: {}, analyzeBtn: node('analyzeBtn')};
  const context = vm.createContext({console, state, elements,
    document: {getElementById: node, get activeElement() {return active;},
      querySelectorAll: () => targets.map(value => ({value}))},
    window: {chordPilot: {analyze: stop('analyze'), prepareStems: stop('prepareStems'),
      analyzeDrums: stop('analyzeDrums'), analyzeMelody: stop('analyzeMelody')}},
    hasChart: () => Boolean(state.chart && Array.isArray(state.chart.bars)), hasProject: () => true,
    openEditorPanel(name) {state.editorPanel = name; panels.push(name);},
    setStatus() {}, clearLog() {}, appendLog() {}, renderBars() {}, renderStems() {}, renderHome() {},
    syncMetaToState() {}, updateButtons() {},
    setAnalysisActive(value) {state.isAnalyzing = value;},
    showErrorDialog(...args) {errors.push(args);},
    renderJobs() {},
    collectAnalysisOptions: () => ({lyrics_enabled: elements.lyricsEnabledInput.checked})
  });
  const shell = read('shell.js');
  vm.runInContext(shell.slice(shell.indexOf('function addJob('), shell.indexOf('function setView(')), context);
  for (const file of ['stem-manifest.js','actions.js','drum-actions.js','melody-actions.js','analysis-workspace.js','prototype-workspace.js']) {
    const source = read(file).split('(function initializeAnalysisWorkspace(){')[0].split('(function initializePrototypeWorkspace(){')[0];
    vm.runInContext(source, context, {filename: file});
  }
  vm.runInContext('syncPrototypeWorkspace=()=>{};', context);
  return {context, node, state, calls, panels, errors, elements, active: () => active,
    run: () => vm.runInContext('runPrototypeTargets()', context),
    open: trigger => context.openAnalysisSetup({currentTarget: trigger}),
    hide: () => context.setAnalysisSetupOpen(false)};
}

test('one setup state supports repeated open/hide and retains controls and return focus', () => {
  const env = environment(), trigger = env.node('analysisSettingsToggle');
  const field = env.node('minBpmInput');field.value = '73';field.checked = true;
  for (let i = 0; i < 3; i++) {
    env.open(trigger);
    assert.equal(env.node('analysisSettingsDock').hidden, false);
    assert.equal(env.active(), env.node('analysisSetupHide'));
    for (const id of ['analysisSettingsToggle','analysisOpenSetupBtn','analyzeBtn']) assert.equal(env.node(id).attrs['aria-expanded'], 'true');
    env.hide();assert.equal(env.node('analysisSettingsDock').hidden, true);
    assert.equal(env.active(), trigger);assert.equal(field.value, '73');assert.equal(field.checked, true);
  }
  assert.equal(env.calls.length, 0, 'opening setup never starts processing');
});

test('a chord refresh completes the same log row it started', async () => {
  const env = environment();
  const result = {bars: [{chord: 'Dm'}]};
  env.context.window.chordPilot.analyze = async () => {
    assert.equal(env.state.jobs[0].status, 'running');
    return result;
  };
  assert.equal(await env.context.runAnalysisWithOptions({}, 'Refreshing chords', 'Reanalysing chords'), result);
  assert.equal(env.state.jobs.length, 1);
  assert.equal(env.state.jobs[0].status, 'done');
  assert.equal(env.state.jobs[0].message, 'Reanalysing chords ready');
  assert.equal(env.state.isAnalyzing, false);
});

test('analysis progress distinguishes vocal separation, rhythm and chord ranking', () => {
  const {context, state} = environment();
  const shell = read('shell.js');
  vm.runInContext(shell.slice(shell.indexOf('function updateAnalysisProgressMessage('), shell.indexOf('function appendLog(')), context);
  state.isAnalyzing = true;
  context.elements.logActiveText = {};
  for (const [line, label] of [
    ['stems: separating vocals/instrumental with RoFormer (model)', 'Separating vocals (BS-RoFormer)...'],
    ['hq: estimating beat grid from drums', 'Estimating tempo & beats...'],
    ['chords: Ranking chord candidates across 245 intervals', 'Ranking chord candidates across 245 intervals...']
  ]) {
    context.updateAnalysisProgressMessage(line);
    assert.equal(context.elements.logActiveText.textContent, label);
  }
});

for (const [target, expected] of [['chords','analyze'], ['lyrics','analyze'], ['drums','analyzeDrums'], ['melody','analyzeMelody'], ['stems','prepareStems']]) {
  test(`Run Selected ${target} reaches existing backend operation and stops on failure`, async () => {
    const env = environment([target]);await env.run();
    assert.equal(env.calls.length, 1);assert.equal(env.calls[0].name, expected);
    assert.equal(env.node('analysisSettingsDock').hidden, true);
    assert.ok(env.panels.includes('log'));assert.equal(env.state.jobs[0].status, 'error');
    if (target === 'chords' || target === 'lyrics') assert.equal(env.calls[0].args[2].lyrics_enabled, target === 'lyrics');
  });
}

test('fresh audio permits initial Chords with Lyrics and required stem preparation in one existing operation', async () => {
  const env = environment(['chords','lyrics','drums','melody','stems'], true);await env.run();
  assert.equal(env.calls.length, 1);assert.equal(env.calls[0].name, 'analyze');
  assert.equal(env.calls[0].args[1], 'high-quality');
  assert.equal(env.calls[0].args[2].lyrics_enabled, true);assert.equal(env.calls[0].args[2].require_stems, true);
});

test('missing stem prepares the dependency; a preparation error prevents transcription', async () => {
  const env = environment(['drums']);env.state.chart.stems = null;await env.run();
  assert.deepEqual(env.calls.map(call => call.name), ['prepareStems']);
});

test('busy, absent source and fresh audio without Chords cannot dispatch processing', async () => {
  for (const condition of ['busy','missing','fresh']) {
    const env = environment(['drums'], condition === 'fresh');
    if (condition === 'busy') env.state.isAnalyzing = true;
    if (condition === 'missing') env.state.audio.exists = false;
    await env.run();assert.equal(env.calls.length, 0);
  }
});

test('Separate Stems opens the model controls and runs only stem preparation', async () => {
  const env = environment();
  env.context.elements.demucsModelInput = env.node('demucsModelInput');
  env.context.collectAnalysisOptions = () => ({demucs_model: 'htdemucs_6s', vocal_separator: 'roformer'});
  env.context.window.chordPilot.prepareStems = async (...args) => {
    env.calls.push(args);
    return {ok: true, stems: [{name: 'vocals'}], extra_stems: [{name: 'guitar'}, {name: 'piano'}]};
  };
  const chart = env.state.chart;
  env.context.openStemSeparation({currentTarget: env.node('separateStemsBtn')});
  assert.equal(env.node('stemSeparationSettings').open, true);
  assert.equal(env.active(), env.node('demucsModelInput'));
  assert.equal(env.calls.length, 0);
  await env.context.runStemSeparation();
  assert.deepEqual(env.calls, [['original.wav', {demucs_model: 'htdemucs_6s', vocal_separator: 'roformer'}, undefined]]);
  assert.equal(env.state.chart, chart);
  assert.equal(chart.bars[0].chord, 'C');
  assert.equal(chart.stems.extra_stems[0].name, 'guitar');
  assert.equal(env.node('analysisSettingsDock').hidden, true);
});

test('source wiring keeps routes, advanced controls, keyboard Hide and one visible Run workflow', () => {
  const html = read('index.html'), setup = read('analysis-workspace.js'), prototype = read('prototype-workspace.js');
  assert.match(html, /data-editor-view="analysis" title="Timeline"/);
  assert.match(html, /data-editor-view="study" title="Passage Lab"/);
  assert.match(html, /nav-label">Lab</);
  assert.match(read('renderer.js'), /analyzeBtn.addEventListener\("click", event => openAnalysisSetup\(event\)\)/);
  assert.match(setup, /analysisSettingsToggle'\).addEventListener\('click',openAnalysisSetup\)/);
  assert.match(setup, /analyze.addEventListener\('click',openAnalysisSetup\)/);
  assert.match(setup, /event.key==='Escape'/);assert.match(setup, /setAnalysisSetupOpen\(false, false\)/);
  assert.doesNotMatch(prototype, /mobileSettings/);assert.match(prototype, /legacy.hidden=true/);
  for (const id of ['analysisPresetInput','chordTimingInput','chordGridInput','chordStabilityInput','tailReductionInput','tailHalfLifeInput','overtoneWeightingInput','lyricsEnabledInput','lyricsSourceInput','rhythmEngineInput','onsetHopInput']) {
    assert.equal(html.split(`id="${id}"`).length - 1, 1, `${id} retained once`);
  }
});

test('setup keyboard events preserve native checkbox Space and Escape returns focus', () => {
  const env = environment(), trigger = env.node('analysisSettingsToggle');env.open(trigger);
  let prevented = false, stopped = false;
  const event = {code: 'Space', key: ' ', target: {closest: () => ({})},
    preventDefault() {prevented = true;}, stopPropagation() {stopped = true;}};
  env.context.handleAnalysisSetupKeydown(event);
  assert.equal(stopped, true);assert.equal(prevented, false, 'native checkbox activation is retained');
  env.context.handleAnalysisSetupKeydown({...event, key: 'Escape'});
  assert.equal(env.node('analysisSettingsDock').hidden, true);assert.equal(env.active(), trigger);
});

test('obsolete settings heading collapse handler is removed', () => {
  assert.doesNotMatch(read('compact-workspace.js'), /querySelector\('\.analysis-options \.section-title strong'\)\.addEventListener/);
});

test('failed lyric refresh retains existing automatic and manual lyric evidence and reports a failed job', async()=>{
 const env=environment(['lyrics']);env.state.chart.duration=4;
 env.state.chart.bars=[{start:0,chord:'C',lyrics:'Prior automatic cue',lyrics_source:'detected',lyric_confidence:.8},{start:2,chord:'F',lyrics:'Manual cue',lyrics_source:'manual'}];
 env.state.chart.lyrics={ok:true,lines:[{start:0,end:1,text:'Prior automatic cue'}],source:'saved'};
 const before=JSON.stringify(env.state.chart);
 env.context.window.chordPilot.analyze=async()=>({bars:[],lyrics:{ok:false,lines:[],error:'Optional lyric model missing'}});
 // legacy success renders these after clobbering lyrics; stub only the paint functions
 env.context.renderTimeline=()=>{};env.context.renderChartPreview=()=>{};env.context.updateRowState=()=>{};
 await env.context.reanalyzeSection('lyrics');
 assert.equal(JSON.stringify(env.state.chart),before);assert.equal(env.state.jobs[0].status,'error');assert.equal(env.errors.length,1);assert.match(env.errors[0][1],/Lyrics unavailable.*Optional lyric model missing/i);
});

for (const edit of ['title','manual lyric','bar structure','none']) {
  test('finishing a chord refresh respects concurrent '+edit, async()=>{
    const env=environment(), chart=env.state.chart;
    chart.title='Original'; chart.bars=[{start:0,chord:'C',lyrics:'Original lyric'}];
    let release; env.context.window.chordPilot.analyze=()=>new Promise(resolve=>release=resolve);
    env.context.preserveMelodyAnalysis=()=>{};env.context.applyAnalyzedChart=result=>env.state.chart=result;
    const pending=env.context.reanalyzeSection('chords');
    assert.equal(env.state.isAnalyzing,true);
    if(edit==='title') chart.title='New title';
    if(edit==='manual lyric') Object.assign(chart.bars[0],{lyrics:'New lyric',lyrics_source:'manual'});
    if(edit==='bar structure') chart.bars.push({start:2,chord:'F'});
    release({title:'Decoder',bars:[{start:0,chord:'D'}]});await pending;
    if(edit==='manual lyric'||edit==='bar structure'){
      assert.equal(env.state.chart, chart);assert.equal(env.state.jobs[0].status,'error');
      assert.match(env.errors[0][1],/chart changed/i);
    }else{
      assert.equal(env.state.chart.title,edit==='title'?'New title':'Original');
      assert.equal(env.state.chart.bars[0].chord,'D');assert.equal(env.state.chart.bars[0].lyrics,'Original lyric');
      assert.equal(env.state.jobs[0].status,'done');
    }
  });
}

for(const scenario of ['split','merge autos','manual collision','manual and auto collide','cleared manual','same grid','before first bar','legacy cue','ambiguous legacy']) {
  test('chord refresh lyric ownership: '+scenario,async()=>{
    const env=environment(),old=env.state.chart;
    const bars=starts=>starts.map(start=>({start,chord:'C'}));
    old.duration=8;old.bars=bars([0,2,4,6]);
    const manual=(i,text)=>Object.assign(old.bars[i],{lyrics:text,lyrics_source:'manual'});
    const lines=[{start:.4,end:.6,text:'one',confidence:.8},{start:1.4,end:1.6,text:'two',confidence:.6}];
    Object.assign(old.bars[0],{lyrics:'one / two',lyrics_source:'auto'});
    old.lyrics={ok:true,lines};
    let times=[0,1,2,4,6], rejects=false, expected;
    const cue=(t,text,type)=>[t,text,type];const one=cue(0,'one','auto'),two=cue(1,'two','auto');
    if(scenario==='split'){manual(1,'manual');expected=[one,two,cue(2,'manual','manual')];}
    if(scenario==='merge autos'){
      old.bars[0].lyrics='one';Object.assign(old.bars[1],{lyrics:'two',lyrics_source:'auto'});lines[1].start=2.4;lines[1].end=2.6;
      times=[0,4,6];expected=[cue(0,'one / two','auto')];
    }
    if(scenario==='manual collision'){times=[0,4,6];manual(0,'first');manual(1,'second');rejects=true;}
    if(scenario==='manual and auto collide'){times=[0,4,6];manual(0,'hold');Object.assign(old.bars[1],{lyrics:'two',lyrics_source:'auto'});lines[1].start=2.4;lines[1].end=2.6;rejects=true;}
    if(scenario==='cleared manual'){manual(0,'');expected=[cue(0,'','manual')];}
    if(scenario==='same grid'){times=[0,2,4,6];manual(1,'keep');expected=[cue(0,'one / two','auto'),cue(2,'keep','manual')];}
    if(scenario==='before first bar'){times=[1,2,4,6];rejects=true;}
    if(scenario==='legacy cue'){Object.assign(old.bars[3],{lyrics:'historical'});expected=[one,two,cue(6,'historical','')];}
    if(scenario==='ambiguous legacy'){Object.assign(old.bars[3],{lyrics:'historical'});times=[0,1,2,4];rejects=true;}
    const original=JSON.stringify(old),ref=JSON.stringify(old.lyrics);
    env.context.window.chordPilot.analyze=async()=>({duration:8,bars:bars(times)});
    env.context.preserveMelodyAnalysis=()=>{};env.context.applyAnalyzedChart=result=>env.state.chart=result;
    await env.context.reanalyzeSection('chords');
    if(rejects){assert.equal(env.state.chart,old);assert.equal(JSON.stringify(old),original);assert.equal(env.state.jobs[0].status,'error');assert.match(env.errors[0][1],/lyric/i);}
    else {assert.equal(env.state.jobs[0].status,'done');assert.deepEqual(env.state.chart.bars.filter(b=>b.lyrics||b.lyrics_source==='manual').map(b=>cue(b.start,b.lyrics,b.lyrics_source||'')),expected);assert.equal(JSON.stringify(env.state.chart.lyrics),ref);}
  });
}

test("abandoning multi-target run cannot stop the next song's chain or continue old targets",async()=>{
 const env=environment(['drums','melody']);const pending=[];
 env.context.AbortController=AbortController;env.context.window.chordPilot.isWebRuntime=true;
 env.context.window.chordPilot.analyzeDrums=(...args)=>new Promise((resolve,reject)=>pending.push({args,resolve,reject}));
 let melodies=0;env.context.window.chordPilot.analyzeMelody=async()=>{melodies++;return {ok:true,events:[]};};
 const old=env.run();while(!pending.length)await new Promise(r=>setImmediate(r));
 env.context.abandonRendererAnalysis();assert.equal(pending[0].args.at(-1).signal.aborted,true);
 env.state.audio={...env.state.audio,path:"other.wav"};env.state.chart={...env.state.chart,bars:[{chord:'Dm'}]};
 const next=env.run();while(pending.length<2)await new Promise(r=>setImmediate(r));
 pending[0].reject(Error("abandoned"));await old;
 assert.equal(env.state.isAnalyzing,true);assert.equal(melodies,0);
 pending[1].resolve({ok:true,events:[]});await next;assert.equal(melodies,1);assert.equal(env.state.isAnalyzing,false);
});

test("external full-recording targets avoid classic stem processing and keep existing session untouched", async()=>{
  const fresh = environment(['chords','drums','melody'],true), old = environment(['chords','drums','melody']);
  for(const env of [fresh,old]){
    env.elements.notesEngineInput={value:'dettato'};
    env.elements.drumEngineInput={value:'dettato'};
    env.context.collectAnalysisOptions=()=>({notes_engine:'dettato',drum_engine:'dettato'});
  }
  await fresh.run();
  assert.equal(fresh.calls.length,1);
  assert.equal(fresh.calls[0].name,'analyze');
  assert.equal(fresh.calls[0].args[2].require_stems,false);
  const original=old.state.chart;
  await old.run();
  assert.equal(old.calls.length,0);
  assert.equal(old.state.chart,original);
  assert.match(old.errors[0][1],/new recording|new session/i);
});

test("changing an optional engine select refreshes the setup run hint immediately", ()=>{
  assert.match(read('prototype-workspace.js'), /chordEngineInput.*notesEngineInput.*drumEngineInput.*lyricsEngineInput.*addEventListener\('change',syncPrototypeWorkspace\)/);
});

test("model clock travels only with selected SheetSage chords and never replaces an existing chart",async()=>{
 for(const fresh of [true,false]){
   const env=environment(['chords'],fresh);
   env.elements.chordEngineInput={value:'sheetsage2-refined'};
   env.elements.sheetsageGridInput={value:'model'};
   env.context.collectAnalysisOptions=()=>({sheetsage_grid:'model'});
   assert.equal(env.context.prototypeExternalEngines(new Set(['chords'])).sheetsage_grid,'model');
   const original=env.state.chart;
   await env.run();
   if(fresh)assert.equal(env.calls[0].args[2].sheetsage_grid,'model');
   else {assert.equal(env.calls.length,0);assert.equal(env.state.chart,original);}
   env.elements.chordEngineInput.value='chordmini';
   assert.equal(env.context.prototypeExternalEngines(new Set(['chords'])).sheetsage_grid,undefined);
 }
});

test('an unavailable optional engine never starts a classic pre-pass, but Classic still runs',async()=>{
 const env=environment(['chords','drums'],true);
 env.elements.chordEngineInput={value:'chordmini',options:[]};
 env.context.window.chordPilot.engineAvailability=async()=>({ok:true,engines:{'sheetsage2-refined':false,chordformer:false,chordmini:false,dettato:false,'moss-music-8b':false}});
 await env.context.refreshEngineAvailability();
 await env.run();assert.equal(env.calls.length,0);assert.match(env.errors.at(-1)[1],/not configured/);
 env.elements.chordEngineInput.value='classic';
 await env.run();assert.equal(env.calls.length,1);assert.equal(env.calls[0].name,'analyze');
});

test('a classic chord-only refresh preserves independent model note streams and marks mismatched receipts historical',async()=>{
 const env=environment(),old=env.state.chart,digest='a'.repeat(64);
 env.state.audio.content_sha256=digest;
 old.duration=4;old.bars=[{start:0,chord:'C'},{start:2,chord:'Dm'}];
 const track={name:'estimated piano',model:'dettato',source:'full mix',source_content_sha256:digest,events:[{start:.25,end:.75,midi:60,velocity:80}]};
 const stale={...track,name:'wrong source',source_content_sha256:'b'.repeat(64)};
 old.tracks=[track,stale];
 const previous=JSON.stringify(old.tracks);
 env.context.window.chordPilot.analyze=async()=>({duration:4,bars:[{start:0,chord:'F'},{start:1,chord:'Dm'},{start:3,chord:'G'}]});
 env.context.applyAnalyzedChart=result=>env.state.chart=result;
 await env.context.reanalyzeSection('chords');
 assert.equal(env.state.jobs[0].status,'done');assert.equal(env.state.chart.bars.length,3);
 assert.equal(JSON.stringify(env.state.chart.tracks?.[0]),JSON.stringify(track));
 assert.equal(env.state.chart.tracks?.[1].stale,true);
 assert.equal(JSON.stringify(old.tracks),previous);
});

test('retaining model tracks never trusts an old structure hash without current media receipt, or replaces new model streams',()=>{
 const env=environment(),hash='a'.repeat(64),track={name:'estimate',source:'full mix',model:'dettato',source_content_sha256:hash,events:[]};
 const previous={tracks:[track]},candidate={structure:{analysis:{source_hash:hash}}};
 env.context.preserveModelTracks(candidate,previous,{url:'unverified'});
 assert.equal(candidate.tracks[0].stale,true);
 assert.equal(track.stale,undefined);
 const newlyEmitted={tracks:[{name:'new estimate'}]};
 env.context.preserveModelTracks(newlyEmitted,previous,{url:'original',content_sha256:hash});
 assert.deepEqual(newlyEmitted.tracks,[{name:'new estimate'}]);
});

test("classic chord refresh keeps verified full-mix notes when the new structure is absent",async()=>{
 const env=environment(),old=env.state.chart,digest='a'.repeat(64);
 env.state.audio.content_sha256=digest;
 old.duration=4;old.bars=[{start:0,chord:'C'},{start:2,chord:'Dm'}];
 old.drums={ok:true,source:'full mix',model:'dettato',source_content_sha256:digest,events:[]};
 old.melody={ok:true,source:'full mix',model:'sheetsage2-refined',source_content_sha256:digest,events:[]};
 env.context.preserveTrackReviews=()=>{};
 env.context.window.chordPilot.analyze=async()=>({duration:4,bars:[{start:0,chord:'F'},{start:2,chord:'G'}]});
 env.context.applyAnalyzedChart=result=>env.state.chart=result;
 await env.context.reanalyzeSection('chords');
 assert.equal(env.state.jobs[0].status,'done');
 assert.equal(env.state.chart.drums.stale,false);assert.equal(env.state.chart.melody.stale,false);
});

test('syncPrototypeWorkspace warns when MOSS lyrics engine is selected without the Lyrics target',()=>{
 const nodes=new Map();
 const node=id=>nodes.has(id)?nodes.get(id):(nodes.set(id,{textContent:'',disabled:false,hidden:false,dataset:{},children:[],replaceChildren(){},append(){},classList:{toggle(){}}}),nodes.get(id));
 const elements={chordEngineInput:{value:'classic'},notesEngineInput:{value:'classic'},drumEngineInput:{value:'classic'},lyricsEngineInput:{value:'moss-music-8b'}};
 const context=vm.createContext({
  console,elements,state:{audio:{path:'a.wav',exists:true},chart:null,jobs:[],currentView:'song',editorPanel:'analysis',isAnalyzing:false,drumBusy:false,melodyBusy:false,study:{busy:false}},
  hasChart:()=>false,optionalEngineBlockReason:()=>'',drawWaveform(){},displayChordSymbol:s=>s,chartKeyText:()=>'C',
  syncAnalysisWorkspace(){},syncPrototypeResumePlayback(){},syncPrototypeResponsiveButtons(){},
  document:{getElementById:node,createElement:()=>({append(){},className:'',textContent:''}),querySelector:()=>({dataset:{}}),querySelectorAll:s=>s.includes('data-prototype-target')?[{value:'chords'}]:[]}
 });
 vm.runInContext(read('prototype-workspace.js').split('(function initializePrototypeWorkspace(){')[0],context);
 vm.runInContext('prototypeWorkspace.ready=true;renderPrototypeJobs=()=>{};renderPrototypePins=()=>{};syncPrototypeResumePlayback=()=>{};syncPrototypeResponsiveButtons=()=>{};syncPrototypeWorkspace();',context);
 assert.match(node('analysisSetupRunHint').textContent,/Enable the Lyrics target to run MOSS/i);
});
