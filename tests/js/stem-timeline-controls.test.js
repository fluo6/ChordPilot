const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./helpers/load-script");
const { mixStemPlayers } = require("../../src/renderer/stem-manifest");

test("actual timeline controls expose solo-only audition without a no-op Mute", () => {
  const element = tag => ({
    tag, children: [], handlers: {}, style: {setProperty(){}}, classList: {toggle(){}},
    setAttribute(key,value){ this[key]=value; },
    append(...nodes){ this.children.push(...nodes); }, appendChild(node){ this.append(node); },
    addEventListener(type, handler){ this.handlers[type]=handler; }, click(detail=0){ this.handlers.click?.({detail}); }, blur(){ this.blurred=true; }
  });
  const players = [["other","base"],["piano","component"],["horn","solo"]].map(([id,mode]) => ({
    stem:{name:id,path:id + ".wav"},lane:{id,mode,...(mode==="component"?{parent:"other"}:{})},muted:mode==="component"
  }));
  const state={stemPlayers:players,chart:{bars:[]},soloStem:null};
  const {buildLane}=loadScript("src/renderer/timeline.js",["buildLane"],{
    state, document:{createElement:element}, timelineBodyWidth:()=>500, drawWaveform(){},
    enableStemMixPlayback(){}, applyStemMix(){}, audioExportSourceForLane:()=>null, createStemVolumeInput:()=>element("input")
  });
  const lanes=players.map(player=>{
    const lane=element("div"); buildLane(lane,{type:"waveform",name:player.stem.name}); return lane;
  });
  assert.equal(players[0].soloBtn["aria-label"],"Solo other");
  assert.equal(players[0].muteBtn["aria-label"],"Mute other");
  assert.equal(players[0].soloBtn["aria-pressed"],"false");
  assert.equal(players[1].muteBtn["aria-pressed"],"true");
  const controls=lanes[2].children[0].children[1].children;
  assert.equal(players[2].muteBtn,null,"solo-only lane must not advertise a Mute button");
  assert.ok(controls.some(c=>c.textContent==="Solo only"),"policy is visible without hovering");
  assert.ok(controls.some(c=>c.tag==="input"),"audition gain remains available");
  const heard=()=>mixStemPlayers(players,state.soloStem).map(p=>p.stem.name);
  assert.deepEqual(heard(),["other"]);
  players[2].soloBtn.click(); assert.deepEqual(heard(),["horn"]);
  players[2].soloBtn.click(); assert.deepEqual(heard(),["other"]);
  players[1].soloBtn.click(); assert.deepEqual(heard(),["piano"],"audition overrides component's initial mute");
  players[1].soloBtn.click(); players[1].muteBtn.click(); assert.deepEqual(heard(),["piano"],"no parent + child double sum");
  players[1].muteBtn.click(); players[0].muteBtn.click(); assert.deepEqual(heard(),[]);

  players[0].soloBtn.click(1);
  assert.equal(players[0].soloBtn.blurred,true,"pointer Solo must not keep Space captured by the button");
  players[0].muteBtn.click(1);
  assert.equal(players[0].muteBtn.blurred,true,"pointer Mute must not keep Space captured by the button");
  players[1].soloBtn.click(0);
  assert.equal(players[1].soloBtn.blurred,undefined,"keyboard activation preserves focus");
});

test("missing selected lane exposes a clear-solo control even with no playable lanes", () => {
  const element = tag => ({
    tag, children: [], handlers: {}, style: {setProperty(){}}, classList: {toggle(){}},
    setAttribute(key,value){ this[key]=value; },
    append(...nodes){ this.children.push(...nodes); }, appendChild(node){ this.append(node); },
    addEventListener(type, handler){ this.handlers[type]=handler; }, click(detail=0){ this.handlers.click?.({detail}); }, blur(){ this.blurred=true; }
  });
  const state={stemPlayers:[],chart:{bars:[]},soloStem:"bass",stemMixMemory:{soloStem:"bass",active:true}};
  let applied=0;
  const {buildLane}=loadScript("src/renderer/timeline.js",["buildLane"],{
    state, document:{createElement:element}, timelineBodyWidth:()=>500, drawWaveform(){},
    enableStemMixPlayback(){}, applyStemMix(){applied++}, audioExportSourceForLane:()=>null,
  });
  const lane=element("div"); buildLane(lane,{type:"waveform",name:"bass",displayName:"bass (unavailable)"});
  const button=lane.children[0].children.flatMap(c=>c.children).find(c=>c.textContent==="Clear solo");
  assert.ok(button,"missing lane needs an explicit way out of silent audition");
  assert.equal(button["aria-label"],"Clear solo");
  assert.equal(button.className,"lane-clear-solo");
  button.click(1);
  assert.equal(state.soloStem,null);
  assert.equal(state.stemMixMemory.soloStem,null,"save/rebuild must not reinstate cleared solo");
  assert.equal(applied,1);
  assert.equal(button.hidden,true);
});

test("a solo retained only in the manifest still gets a timeline row for Clear solo", () => {
  const stems = { ok: true, stems: [], manifest: { version: 1, lanes: [{ id: "horn", mode: "solo" }] } };
  const state = { chart: { bars: [], stems }, stemPlayers: [], soloStem: "horn" };
  const element = () => ({ style: {}, appendChild() {} });
  const noop = () => {};
  const rows = [];
  const { renderTimeline, context } = loadScript("src/renderer/timeline.js", ["renderTimeline"], {
    state, document: { createElement: element }, StemManifest: require("../../src/renderer/stem-manifest"),
    elements: { chordLane: element(), lyricLane: element(), beatLane: element(), visualStemLanes: element(), timelineSummary: element() },
    applyTimelineZoom: noop, hasChart: () => true, lyricEntries: () => [], chartKeyText: noop,
    stemLaneLabel: name => name
  });
  Object.assign(context, { buildBeatLane: noop, buildLane: (_, options) => rows.push(options),
    updateTimelineSelection: noop, updatePlayhead: noop });
  renderTimeline();
  assert.equal(rows.find(row => row.name === "horn")?.displayName, "horn (unavailable)");
  assert.deepEqual(stems.stems, [], "never manufacture a saved media row");
  stems.manifest.lanes = [];
  rows.length = 0;
  renderTimeline();
  assert.equal(rows.find(row => row.name === "horn")?.displayName, "horn (unavailable)",
    "a removed lane still exposes Clear solo in the refreshed song");
  assert.deepEqual(stems.stems, []);
});
test("unavailable restricted lane exposes a keyboard-accessible Reset mix control",()=>{
 const element=tag=>({tag,children:[],handlers:{},style:{setProperty(){}},classList:{toggle(){}},
  setAttribute(k,v){this[k]=v;},append(...items){this.children.push(...items);},appendChild(n){this.append(n);},
  addEventListener(k,v){this.handlers[k]=v;}});
 const state={stemPlayers:[],chart:{bars:[]},soloStem:null};
 let cleared;
 const {buildLane}=loadScript("src/renderer/timeline.js",["buildLane"],{state,document:{createElement:element},
  timelineBodyWidth:()=>500,drawWaveform(){},audioExportSourceForLane:()=>null,
  missingRestrictedMixLanes:()=>["bass"],clearMissingMixRestriction:name=>{cleared=name;return true;}});
 const lane=element("div");buildLane(lane,{name:"bass",displayName:"bass (unavailable)",type:"waveform"});
 const button=lane.children[0].children.flatMap(c=>c.children).find(c=>c.textContent==="Reset mix");
 assert.ok(button);assert.equal(button.type,"button");
 button.handlers.click();assert.equal(cleared,"bass");assert.equal(button.hidden,true);
});

test("a retired export control cannot export its old take after same-name lane replacement",()=>{
 const element=tag=>({tag,children:[],handlers:{},style:{setProperty(){}},classList:{toggle(){}},setAttribute(){},append(...x){this.children.push(...x);},appendChild(n){this.append(n);},addEventListener(k,v){this.handlers[k]=v;}});
 const old={stem:{name:"bass",path:"old",content_sha256:"a".repeat(64)},muted:false,lane:{mode:"base"}};
 const state={stemPlayers:[old],chart:{title:"Song",bars:[]},audio:{path:"mix"},soloStem:null};let sent=[],notice;
 const {buildLane}=loadScript("src/renderer/timeline.js",["buildLane"],{state,document:{createElement:element},timelineBodyWidth:()=>500,drawWaveform(){},
  createStemVolumeInput:()=>element("input"),exportAudioTrack:x=>sent.push(x),setStatus:x=>notice=x});
 const build=()=>{const lane=element("div");buildLane(lane,{type:"waveform",name:"bass"});return lane.children[0].children.flatMap(c=>c.children).find(c=>c.className==="lane-export");};
 const button=build();button.handlers.click();assert.equal(sent.length,1);
 state.stemPlayers=[{...old,stem:{...old.stem,content_sha256:"b".repeat(64)}}];button.handlers.click();
 assert.equal(sent.length,1);assert.match(notice,/take changed/i);
 build().handlers.click();assert.equal(sent.length,2);assert.equal(sent[1].expectedTrackHash,"b".repeat(64));
});
