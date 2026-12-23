const test = require('node:test');
const assert = require('node:assert/strict');
const {loadScript, plain} = require('./helpers/load-script');

function layout() {
  return loadScript('src/renderer/chart-layout.js', ['chordBeatLayout', 'chartBeatAtTime', 'isShortChartCarry', 'packChordLabelRow']);
}

test('chord onsets and durations use measured beats, including offbeats and tempo changes', () => {
  const {chordBeatLayout, chartBeatAtTime} = layout();
  const chart = {time_signature:'4/4', beat_times:[10,10.4,11,11.5,12.2]};
  const bar = {start:10};
  const events = [{start:10,end:10.7,chord:'E'}, {start:10.7,end:11.5,chord:'D/F#'}, {start:11.5,end:12.2,chord:'Amaj9'}];
  const snapshot = JSON.stringify({chart,bar,events});
  const model = chordBeatLayout(bar,12.2,chart,events);
  assert.deepEqual(plain(model.anchors),[10,10.4,11,11.5,12.2]);
  assert.deepEqual(plain(model.events).map(e=>[e.offset,e.duration]),[[0,1.5],[1.5,1.5],[3,1]]);
  assert.equal(chartBeatAtTime(10.7,model),1.5);
  assert.equal(chartBeatAtTime(50,model),4);
  assert.equal(JSON.stringify({chart,bar,events}),snapshot);
});

test('legacy bars, pickup measures and incomplete beat maps retain their actual lengths', () => {
  const {chordBeatLayout} = layout();
  const model = chordBeatLayout({start:0,pickup_beats:2},1,{time_signature:'4/4',beat_times:[0,.5,1]},[{start:0,end:1,chord:'C'}]);
  assert.equal(model.beats,2);
  assert.deepEqual(plain(model.labels),[3,4]);
  assert.equal(model.events[0].duration,2);
  const fallback = chordBeatLayout({start:2},5,{time_signature:'3/4',beat_times:[]},[{start:2,end:5,chord:'F'}]);
  assert.deepEqual(plain(fallback.anchors),[2,3,4,5]);
  assert.deepEqual(plain(fallback.labels),[1,2,3]);
});

test('events are clipped to the measure without filling rests or changing the saved event', () => {
  const {chordBeatLayout} = layout();
  const model = chordBeatLayout({start:0},2,{time_signature:'4/4'},[{start:-1,end:.5,chord:'C'},{start:1,end:3,chord:'G'}]);
  assert.deepEqual(plain(model.events).map(e=>[e.offset,e.duration,e.eventIndex]),[[0,1,0],[2,2,1]]);
});

test('only an actual same-symbol carry is eligible for a compact marker', () => {
  const {isShortChartCarry} = layout();
  const previous = {start:1.254,end:3.06,chord:'C9'};
  const carry = {start:3.06,end:3.065,chord:'C9'};
  const snapshot = JSON.stringify([previous,carry]);
  assert.equal(isShortChartCarry(carry, previous, 3.06),true);
  assert.equal(isShortChartCarry({...carry,chord:'C9/E'}, previous, 3.06),false);
  assert.equal(isShortChartCarry({...carry,start:3.061}, previous, 3.06),false);
  assert.equal(isShortChartCarry(carry, {...previous,end:3.05}, 3.06),false);
  assert.equal(isShortChartCarry({...carry,end:5.94}, previous, 3.06),false);
  assert.equal(isShortChartCarry({start:4.29,end:4.51,chord:'Cm11'}, previous, 3.06),false);
  assert.equal(isShortChartCarry({start:5.956,end:5.961,chord:'C#13'}, previous, 5.94),false);
  assert.equal(isShortChartCarry(carry, null, 3.06),false);
  assert.equal(JSON.stringify([previous,carry]),snapshot);
});

test('Grid and iReal keep seek targets while marking only the carry', () => {
  const {chordBeatLayout,isShortChartCarry} = layout();
  const node = () => ({
    children: [], dataset: {}, style: {}, attributes: {}, listeners: {},
    append(child) { this.children.push(child); },
    appendChild(child) { this.append(child); },
    setAttribute(key,value) { this.attributes[key]=value; },
    addEventListener(key,value) { this.listeners[key]=value; }
  });
  const bars=[{start:0},{start:3.06}];
  const events=[
    [{start:0,end:3.06,chord:'C9'}],
    [{start:3.06,end:3.065,chord:'C9'},{start:3.065,end:4.29,chord:'Bmaj7'},
     {start:4.29,end:4.51,chord:'Cm11'},{start:4.51,end:5.94,chord:'C13'}]
  ];
  const seek=[];
  const snapshot=JSON.stringify(events);
  const {appendChordBeatTrack,context}=loadScript('src/renderer/bars.js',['appendChordBeatTrack'],{
    state:{chart:{bars}}, elements:{simplifyChordsInput:{checked:false}},
    document:{createElement:node}, chordBeatLayout, isShortChartCarry,
    chordDisplayParts:loadScript('src/renderer/chord-display.js',['chordDisplayParts']).chordDisplayParts,
    barEndTime:index=>index===0?3.06:5.94, chordEventsForBar:index=>events[index],
    selectBar:(...args)=>seek.push(args)
  });
  context.barEndTime=index=>index===0?3.06:5.94;
  context.chordEventsForBar=index=>events[index];
  context.selectBar=(...args)=>seek.push(args);
  for (const ireal of [false,true]) {
    const track=node();
    appendChordBeatTrack(track,1,ireal);
    const regions=track.children.filter(child=>child.className==='chord-beat-event');
    assert.equal(regions.length,4);
    assert.equal(track.dataset.chordDensity,'compact');
    assert.equal(regions[0].children[0].textContent,'→');
    assert.match(regions[0].attributes['aria-label'],/C9.*previous bar/);
    assert.equal(regions[0].dataset.start,3.06);
    assert.equal(regions[0].dataset.end,3.065);
    const label=regions[2].children[0];
    assert.match(regions[2].attributes['aria-label'],/^Cm11 ·/);
    assert.equal(label.attributes['aria-label'],'Cm11');
    assert.notEqual(label.textContent,'→');
    regions[2].listeners.click({stopPropagation(){}});
  }
  assert.deepEqual(seek,[[1,true,2],[1,true,2]]);
  assert.equal(JSON.stringify(events),snapshot);
});

test('one row packs close chords in chronological order without losing safe beat space', () => {
  const {packChordLabelRow} = layout();
  const labels = [
    {onset:0,width:16}, {onset:.5,width:35},
    {onset:58,width:43}, {onset:95,width:35}
  ];
  const snapshot=JSON.stringify(labels);
  assert.deepEqual(plain(packChordLabelRow(labels,147)),[0,22,63,112]);
  assert.deepEqual(plain(packChordLabelRow([{onset:18,width:26},{onset:180,width:30}],225)),[18,180]);
  assert.deepEqual(plain(packChordLabelRow([{onset:94,width:23}],100)),[77]);
  assert.equal(JSON.stringify(labels),snapshot);
});

test('appendIrealChord stays intact for staff overlays and appendChartChord keeps tonic accidentals leading', () => {
  const el = tag => ({
    tagName: String(tag).toUpperCase(), className: '', textContent: '', children: [], attributes: {},
    append(...items) { this.children.push(...items); },
    appendChild(item) { this.children.push(item); return item; },
    setAttribute(k, v) { this.attributes[k] = v; }
  });
  const doc = { createElement: el, createElementNS: (_ns, tag) => el(tag), createTextNode: text => ({ textContent: text }) };
  const { appendIrealChord, appendChartChord } = loadScript('src/renderer/bars.js', ['appendIrealChord', 'appendChartChord'], {
    document: doc,
    chordDisplayParts: loadScript('src/renderer/chord-display.js', ['chordDisplayParts']).chordDisplayParts
  });

  const staffLabel = el('button');
  appendIrealChord(staffLabel, 'Bbm7b5/Eb');
  assert.deepEqual(staffLabel.children.map(c => [c.tagName, c.className, c.textContent]), [
    ['SPAN', 'ireal-root', 'B♭'],
    ['SPAN', 'ireal-quality', '-'],
    ['SUP', '', '7♭5'],
    ['SPAN', 'ireal-bass', '/E♭']
  ]);

  const letter = el('span');
  appendChartChord(letter, 'F#dim7', true);
  assert.equal(letter.children[0].className, 'chart-chord-root');
  assert.equal(letter.children[0].textContent, 'F');
  assert.equal(letter.children[1].className, 'chart-chord-stack');
  assert.equal(letter.children[1].children[0].textContent, '♯');
  assert.equal(letter.children[1].children[1].textContent, '°7');

  const tonic = el('span');
  appendChartChord(tonic, '♯4°7', true);
  assert.equal(tonic.children[0].className, 'chord-upper chord-leading');
  assert.equal(tonic.children[0].textContent, '♯');
  assert.equal(tonic.children[1].className, 'chart-chord-root');
  assert.equal(tonic.children[1].textContent, '4');
  assert.equal(tonic.children[2].className, 'chart-chord-stack');
  assert.deepEqual(tonic.children[2].children.map(c => c.textContent), ['°7']);

  const tonicSlash = el('span');
  appendChartChord(tonicSlash, '♭7ø7/♭3', true);
  assert.equal(tonicSlash.children[0].textContent, '♭');
  assert.equal(tonicSlash.children[1].textContent, '7');
  assert.equal(tonicSlash.children[3].className, 'chart-chord-bass');
  assert.equal(tonicSlash.children[3].children[1].textContent, '♭3');
});

test('Grid and iReal label contiguous harmony once without changing seek targets', () => {
  const node = () => ({
    children: [], dataset: {}, style: {}, attributes: {}, listeners: {},
    append(child) { this.children.push(child); },
    setAttribute(key, value) { this.attributes[key] = value; },
    addEventListener(key, value) { this.listeners[key] = value; }
  });
  const chart = {bars: [{start:0}, {start:4}], time_signature:'4/4'};
  const events = [
    [{start:0,end:.04,chord:'Bbm7'}, {start:.04,end:3.94,chord:'Bbm7'}, {start:3.94,end:4,chord:'Bbm7'}],
    [{start:4,end:5,chord:'Bbm7'}, {start:5.25,end:6,chord:'Bbm7'}, {start:6,end:8,chord:'Bbm7/Db'}],
  ];
  const snapshot = JSON.stringify(events);
  const seek = [];
  const {appendChordBeatTrack, context} = loadScript('src/renderer/bars.js', ['appendChordBeatTrack'], {
    state:{chart}, document:{createElement:node,createElementNS:node,createTextNode:s=>s}, ...layout(),
    elements:{simplifyChordsInput:{checked:false}}, chordDisplayParts:loadScript('src/renderer/chord-display.js',['chordDisplayParts']).chordDisplayParts,
    selectBar:(...args)=>seek.push(args)
  });
  context.barEndTime = i=>4*(i+1);
  context.selectBar = (...args)=>seek.push(args);
  context.chordEventsForBar = i=>events[i];
  for (const ireal of [false,true]) {
    for (const [i,wanted,guide] of [[0,[1,0,0],'false'], [1,[1,1,1],'true']]) {
      const track = node();
      appendChordBeatTrack(track,i,ireal);
      const regions = track.children.filter(child=>child.className==='chord-beat-event');
      assert.deepEqual(regions.map(r=>r.children.length), wanted);
      assert.deepEqual(regions.map(r=>[r.dataset.start,r.dataset.end]), events[i].map(e=>[e.start,e.end]));
      assert.equal(track.dataset.beatGuides,guide);
      regions[1].listeners.click({stopPropagation(){}});
    }
  }
  assert.deepEqual(seek,[[0,true,1],[1,true,1],[0,true,1],[1,true,1]]);
  assert.equal(JSON.stringify(events),snapshot);
});

test('a short opening slice must not turn a full bar of the same chord into a carry arrow', () => {
  const node = () => ({
    children: [], dataset: {}, style: {},
    append(child) { this.children.push(child); },
    setAttribute() {}, addEventListener() {}
  });
  const events = [
    [{start:0,end:4,chord:'C'}],
    [{start:4,end:4.01,chord:'C'}, {start:4.01,end:4.02,chord:'C'}, {start:4.02,end:8,chord:'C'}]
  ];
  const {appendChordBeatTrack, context} = loadScript('src/renderer/bars.js', ['appendChordBeatTrack'], {
    state:{chart:{bars:[{start:0},{start:4}]}}, document:{createElement:node}, ...layout(),
    elements:{simplifyChordsInput:{checked:false}},
    chordDisplayParts:loadScript('src/renderer/chord-display.js',['chordDisplayParts']).chordDisplayParts
  });
  context.barEndTime = () => 8;
  context.chordEventsForBar = i => events[i];
  for (const ireal of [false,true]) {
    const track = node();
    appendChordBeatTrack(track,1,ireal);
    const regions = track.children.filter(child => child.className === 'chord-beat-event');
    assert.equal(regions.length,3);
    const labels = regions.flatMap(r => r.children);
    assert.equal(labels.length,1);
    assert.equal(labels[0].children[0]?.textContent,'C');
  }
});

test('only the current seek region plays while a repeated label stays lit until the run ends', () => {
  const events = [[0,1],[1,2],[2,3]].map(([start,end]) => {
    const classes = new Set();
    return {dataset:{start,end},classes,classList:{toggle(name,on) { if (on) classes.add(name); else classes.delete(name); }}};
  });
  events[0].dataset.chordLabelEnd = 2;
  const node = {style:{setProperty(){}},classList:{toggle(){}},setAttribute(){},removeAttribute(){},
    querySelectorAll:() => events};
  const {updateChartPlayback,chartPlaybackNodes} = loadScript('src/renderer/chart-layout.js',
    ['updateChartPlayback','chartPlaybackNodes'], {
      elements:{chartPreview:{}},state:{selectedIndex:-1,chart:{bars:[{start:0}],duration:3}}
    });
  chartPlaybackNodes.set(0,[node]);
  updateChartPlayback(1,0);
  assert.deepEqual(events.map(e => e.classes.has('playing')),[false,true,false]);
  assert.ok(events[0].classes.has('label-playing'));
  updateChartPlayback(2,0);
  assert.equal(events[0].classes.size,0);
  updateChartPlayback(1.5,0);
  updateChartPlayback(3,-1);
  assert.ok(events.every(e => e.classes.size === 0));
});

test('dense chord measures scale only as far as needed, with a bounded readable minimum',()=>{
 const {chordLabelFitScale}=loadScript('src/renderer/chart-layout.js',['chordLabelFitScale']);
 assert.equal(chordLabelFitScale([{width:28}],100),1);
 assert.equal(chordLabelFitScale([{width:50},{width:50}],96),.9);
 assert.equal(chordLabelFitScale([{width:80},{width:80},{width:80}],100),.78);
});
