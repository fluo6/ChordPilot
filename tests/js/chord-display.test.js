const test = require('node:test');
const assert = require('node:assert/strict');
const { loadScript, plain } = require('./helpers/load-script');

function display(preferences = {}, chart = { key: 'C' }, storage = {}) {
  const state = { chart, chordDisplayPreferences: preferences };
  return loadScript('src/renderer/chord-display.js', [
    'formatChordDisplay', 'formatChordDisplayParts', 'normalizeChordDisplayPreferences', 'initializeChordDisplay'
  ], { state, elements: {}, localStorage: { getItem: () => storage.value || null, setItem: (_, value) => { storage.value = value; } } });
}

test('text and jazz spellings preserve chord identity and slash bass', () => {
  const text = display();
  assert.equal(text.formatChordDisplay('Dm11'), 'Dm11');
  const jazz = display({ style: 'jazz' });
  for (const [input, expected] of [['Dm11','D−11'],['Cmaj9/E','CΔ9/E'],['Bm7b5','Bø7'],['Bdim7','B°7'],['Caug','C+'],['Cmmaj7','C−Δ7'],['Cmmaj9','C−Δ9'],['C13b9','C13b9'],['C7b9#11','C7b9#11'],['C6/9/E','C6/9/E'],['N.C.','N.C.']]) {
    assert.equal(jazz.formatChordDisplay(input), expected);
  }
});

test('number roots and inversions use the supplied key without changing quality', () => {
  const numbers = display({ roots: 'tonic' });
  assert.equal(numbers.formatChordDisplay('Dm11'), '2m11');
  assert.equal(numbers.formatChordDisplay('F/A'), '4/6');
  assert.equal(numbers.formatChordDisplay('Eb7#9'), '♭3 7#9');
  assert.equal(numbers.formatChordDisplay('Dm11', 'D'), '1m11');
  assert.equal(display({roots:'tonic',style:'jazz'}).formatChordDisplay('Dm11'), '2−11');
  assert.equal(numbers.formatChordDisplay('C6/9/E'), '1 6/9/3');
});

test('minor tonic and relative-major numbering are both supported', () => {
  assert.equal(display({roots:'tonic'}, {key:'Am'}).formatChordDisplay('Am7'), '1m7');
  assert.equal(display({roots:'relative'}, {key:'Am'}).formatChordDisplay('Am7'), '6m7');
  assert.equal(display({roots:'relative'}, {key:'C#m'}).formatChordDisplay('C#m7'), '6m7');
  assert.equal(display({roots:'relative'}, {key:'E♭ minor'}).formatChordDisplay('Ebm7'), '6m7');
});

test('number notation falls back to letters without a valid key', () => {
  assert.equal(display({roots:'tonic'}, null).formatChordDisplay('Dm11'), 'Dm11');
  assert.equal(display({roots:'tonic'}, {key:'unknown'}).formatChordDisplay('Dm11'), 'Dm11');
});

test('six-nine aliases display consistently without confusing inversion bass', () => {
  assert.equal(display().formatChordDisplay('C69/E'), 'C6/9/E');
  assert.equal(display({style:'jazz'}).formatChordDisplay('Cm69/G'), 'C−6/9/G');
  assert.equal(display({roots:'tonic'}).formatChordDisplay('C69/E'), '1 6/9/3');
});

test('display preferences survive reload and tolerate invalid stored values', () => {
  const d = display({}, null, {value:'{"style":"jazz","roots":"relative"}'});
  d.initializeChordDisplay();
  assert.equal(d.formatChordDisplay('Dm11','C'), '2−11');
  assert.deepEqual(plain(d.normalizeChordDisplayPreferences({style:'bad',roots:'bad'})), {style:'text',roots:'letters'});
  assert.doesNotThrow(() => display({}, null, {value:'broken json'}).initializeChordDisplay());
});

test('chart labels use the preference while stored chord names remain canonical', () => {
  const state = {chart:{key:'C',analysis_engine:{options:{simplify_chords:false}}},chordDisplayPreferences:{style:'jazz',roots:'tonic'}};
  const formatter = loadScript('src/renderer/chord-display.js',['formatChordDisplay'],{state});
  const bars = loadScript('src/renderer/bars.js',['barChordText','displayChordSymbol'],{state,elements:{},formatChordDisplay:formatter.formatChordDisplay});
  const bar = {chord:'Dm11',confidence:.9,alternatives:[]};
  const before = JSON.stringify(bar);
  assert.equal(bars.barChordText(bar),'2−11');
  assert.equal(JSON.stringify(bar),before);
  state.chordDisplayPreferences={style:'text',roots:'letters'};
  assert.equal(bars.barChordText(bar),'Dm11');
});

test('G-flat spelling keeps roots and slash basses flat without changing qualities or numbers', () => {
  const letters = display({}, {key:'Gb'});
  assert.equal(letters.formatChordDisplay('F#6/9/C#'), 'Gb6/9/Db');
  assert.equal(letters.formatChordDisplay('C#7b9#11', 'G♭'), 'Db7b9#11');
  assert.equal(letters.formatChordDisplay('Gdim7'), 'Gdim7');
  assert.equal(letters.formatChordDisplay('F#6/9/C#','F#'), 'F#6/9/C#');
  assert.equal(display({roots:'tonic'},{key:'Gb'}).formatChordDisplay('F#6/9/C#'), '1 6/9/5');
});

test('major M key and minor m key remain distinct in relative number and numbered score views',()=>{
 const d=display({roots:'relative'});
 assert.equal(d.formatChordDisplay('C','CM'),'1');
 assert.equal(d.formatChordDisplay('Cm','Cm'),'6m');
 const {chordDisplayPitch}=loadScript('src/renderer/chord-display.js',['chordDisplayPitch']);
 const {numberedChartKey}=loadScript('src/renderer/numbered-chart.js',['numberedChartKey'],{chordDisplayPitch});
 assert.equal(numberedChartKey({key:'EbM'}).minor,false);
 assert.equal(numberedChartKey({key:'EbM'}).name,'Eb');
 assert.equal(numberedChartKey({key:'D♭ minor'}).minor,true);
});

test('lowercase imported chord roots and inversions format the same as uppercase',()=>{
 const letters=display({style:'jazz'});
 const numbers=display({roots:'tonic'});
 assert.equal(letters.formatChordDisplay('f#m7/c#'),'F#−7/C#');
 assert.equal(numbers.formatChordDisplay('f♯m7/c♯'),'♯4m7/♭2');
 assert.equal(numbers.formatChordDisplay('ebM7/bb'),'♭3maj7/♭7');
});

test('accepted jazz aliases have consistent text and jazz display without changing chord identity',()=>{
 const text=display(),jazz=display({style:'jazz'});
 for(const [input,expected] of [['C-7','Cm7'],['C–7','Cm7'],['C−7','Cm7'],['Cminor9','Cm9'],['CM7','Cmaj7'],['CM6/9/E','C6/9/E'],['CmM7','Cmmaj7']]){
  assert.equal(text.formatChordDisplay(input),expected,input);
 }
 assert.equal(jazz.formatChordDisplay('Bm7♭5'),'Bø7');
 assert.equal(jazz.formatChordDisplay('C-M7'),'C−Δ7');
 assert.equal(jazz.formatChordDisplay('CM11'),'CM11','unsupported uppercase-major label is not silently reinterpreted');
});
