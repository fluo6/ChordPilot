const test = require("node:test");
const assert = require("node:assert/strict");
const { loadScript } = require("./helpers/load-script");

function control(value = "") { return { value, checked: false, disabled: false }; }

test("analysis timing options default to Auto/beat and round-trip through controls", () => {
  const elements = {
    analysisPresetInput: control("general"), analysisPresetHint: {},
    chordTimingInput: control("auto"), chordGridInput: control("beat"), chordStabilityInput: control("detailed"),
    tailReductionInput: control("0"), tailHalfLifeInput: control("0.5"), overtoneWeightingInput: control("50"),
    rhythmEngineInput: control("onset"), analysisKeyInput: control(), minBpmInput: control("60"), maxBpmInput: control("190"), beatOffsetInput: control("0"), barPhaseInput: control("0"),
    onsetFrameInput: control("2048"), onsetHopInput: control("512"), chromaLowInput: control("65"), chromaHighInput: control("1800"),
    alternativesInput: control("6"), chordSourceInput: control("auto"), demucsModelInput: control("htdemucs_6s"),
    vocalSeparatorInput: control("auto"), dereverbInput: control(), useCacheInput: control(),
    simplifyChordsInput: control(), lyricsEnabledInput: control(), lyricsSourceInput: control("auto"), lyricsModelInput: control("tiny"), lyricsLanguageInput: control()
  };
  const { collectAnalysisOptions, applyAnalysisOptions, applyAnalysisPreset, updateAnalysisPresetState } = loadScript("src/renderer/shell.js", ["collectAnalysisOptions", "applyAnalysisOptions", "applyAnalysisPreset", "updateAnalysisPresetState"], { elements });
  assert.equal(collectAnalysisOptions().chord_timing, "auto");
  assert.equal(collectAnalysisOptions().chord_grid, "beat");
  applyAnalysisOptions({bar_phase:2,beat_offset:.5});
  assert.equal(collectAnalysisOptions().bar_phase,2);
  assert.equal(collectAnalysisOptions().beat_offset,.5);
  applyAnalysisOptions({rhythm_engine:'beat_this',bar_phase:2});
  assert.equal(collectAnalysisOptions().rhythm_engine,'beat_this');
  assert.equal(collectAnalysisOptions().bar_phase,0);
  applyAnalysisOptions({rhythm_engine:'beat_this_steady',min_bpm:60,max_bpm:90,bar_phase:2});
  assert.equal(collectAnalysisOptions().rhythm_engine,'beat_this_steady');
  assert.equal(collectAnalysisOptions().bar_phase,0);
  assert.equal(elements.minBpmInput.disabled,false);
  assert.equal(elements.maxBpmInput.disabled,false);
  assert.equal(elements.barPhaseInput.disabled,true);
  assert.equal(elements.barPhaseInput.disabled,true);
  applyAnalysisOptions({rhythm_engine:'onset'});
  assert.equal(elements.barPhaseInput.disabled,false);
  assert.equal(collectAnalysisOptions().chord_stability, "detailed");
  assert.equal(collectAnalysisOptions().overtone_weighting, .5);
  applyAnalysisOptions({ overtone_weighting: .8 });
  assert.equal(collectAnalysisOptions().overtone_weighting, .8);
  applyAnalysisOptions({ overtone_weighting: 0 });
  assert.equal(collectAnalysisOptions().overtone_weighting, 0);
  applyAnalysisOptions({ chord_timing: "auto", chord_stability: "sustained" });
  assert.equal(collectAnalysisOptions().chord_stability, "sustained");
  assert.equal(elements.chordStabilityInput.disabled, false);
  applyAnalysisOptions({ chord_timing: 'auto', tail_reduction: .5, tail_half_life: .75 });
  assert.equal(collectAnalysisOptions().tail_reduction, .5);
  assert.equal(collectAnalysisOptions().tail_half_life, .75);
  applyAnalysisOptions({ chord_timing: "fixed", chord_grid: "half_beat" });
  assert.equal(collectAnalysisOptions().chord_timing, "fixed");
  assert.equal(collectAnalysisOptions().chord_grid, "half_beat");
  applyAnalysisOptions({}, { legacyDefaults: true });
  assert.equal(collectAnalysisOptions().chord_timing, "legacy");
  assert.equal(collectAnalysisOptions().chord_grid, "beat");
  assert.equal(elements.chordGridInput.disabled, true);
  assert.equal(elements.chordStabilityInput.disabled, true);
  assert.equal(elements.tailReductionInput.disabled, true);
  assert.equal(elements.overtoneWeightingInput.disabled, true);
  assert.equal(collectAnalysisOptions().chord_stability, "detailed");
  applyAnalysisOptions({ known_key: "F", chord_source: "other", demucs_model: "mdx_extra", lyrics_enabled: true });
  applyAnalysisPreset("clean_guitar");
  const guitar = collectAnalysisOptions();
  assert.equal(guitar.chord_stability, "sustained");
  assert.equal(guitar.chord_grid, "beat");
  assert.equal(guitar.tail_reduction, .2);
  assert.equal(guitar.overtone_weighting, 0);
  assert.equal(guitar.known_key, "F");
  assert.equal(guitar.chord_source, "other");
  assert.equal(guitar.demucs_model, "mdx_extra");
  assert.equal(guitar.lyrics_enabled, true);
  assert.equal(elements.analysisPresetInput.value, "clean_guitar");
  applyAnalysisPreset("piano");
  assert.equal(collectAnalysisOptions().chord_grid, "half_beat");
  assert.equal(collectAnalysisOptions().chord_stability, "sustained");
  assert.equal(elements.analysisPresetInput.value, "piano");
  applyAnalysisPreset("rhythmic_keys");
  assert.equal(collectAnalysisOptions().chord_grid, "beat");
  assert.equal(collectAnalysisOptions().chord_stability, "balanced");
  assert.equal(collectAnalysisOptions().tail_reduction, .2);
  assert.equal(collectAnalysisOptions().overtone_weighting, .5);
  assert.equal(collectAnalysisOptions().known_key, "F");
  assert.equal(collectAnalysisOptions().chord_source, "other");
  assert.equal(elements.analysisPresetInput.value, "rhythmic_keys");
  applyAnalysisPreset("reverb_fx");
  assert.equal(collectAnalysisOptions().tail_half_life, .8);
  assert.equal(collectAnalysisOptions().chord_stability, "balanced");
  assert.equal(elements.analysisPresetInput.value, "reverb_fx");
  applyAnalysisPreset("clean_guitar");
  elements.tailReductionInput.value = "30";
  updateAnalysisPresetState();
  assert.equal(elements.analysisPresetInput.value, "custom");
  applyAnalysisOptions(guitar, { legacyDefaults: true });
  assert.equal(elements.analysisPresetInput.value, "clean_guitar");
  applyAnalysisPreset("fast_changes");
  assert.equal(collectAnalysisOptions().chord_grid, "half_beat");
  assert.equal(collectAnalysisOptions().chord_stability, "detailed");
  assert.equal(collectAnalysisOptions().tail_reduction, 0);
  applyAnalysisPreset("general");
  assert.equal(collectAnalysisOptions().chord_grid, "beat");
  assert.equal(collectAnalysisOptions().overtone_weighting, .5);
  const beforeCustom = JSON.stringify(collectAnalysisOptions());
  applyAnalysisPreset("custom");
  assert.equal(JSON.stringify(collectAnalysisOptions()), beforeCustom);
  applyAnalysisOptions({ demucs_model: "htdemucs_6s", vocal_separator: "roformer", dereverb: true });
  assert.equal(collectAnalysisOptions().demucs_model, "htdemucs_6s");
  assert.equal(collectAnalysisOptions().vocal_separator, "roformer");
  assert.equal(collectAnalysisOptions().dereverb, true);
  applyAnalysisOptions({}, { legacyDefaults: true });
  assert.equal(collectAnalysisOptions().demucs_model, "htdemucs");
  assert.equal(collectAnalysisOptions().vocal_separator, "auto");
  assert.equal(collectAnalysisOptions().dereverb, false);
});

test("optional engine selections round-trip, but defaults leave legacy options unchanged", () => {
  const base = new Proxy({}, {get(target,key){return target[key] ||= control();}});
  const {collectAnalysisOptions,applyAnalysisOptions}=loadScript("src/renderer/shell.js",["collectAnalysisOptions","applyAnalysisOptions"],{elements:base});
  applyAnalysisOptions({chord_engine:"chordmini",notes_engine:"dettato",drum_engine:"dettato",lyrics_engine:"moss-music-8b",lyrics_enabled:true});
  const chosen=collectAnalysisOptions();
  assert.equal(chosen.chord_engine,"chordmini");
  assert.equal(chosen.notes_engine,"dettato");
  assert.equal(chosen.drum_engine,"dettato");
  assert.equal(chosen.lyrics_engine,"moss-music-8b");
  applyAnalysisOptions({});
  assert.equal(collectAnalysisOptions().chord_engine,undefined);
});

test("SheetSage estimated grid is explicit, scoped and restored without changing classic defaults",()=>{
 const elements=new Proxy({}, {get(target,key){return target[key] ||= control();}});
 const {collectAnalysisOptions,applyAnalysisOptions}=loadScript("src/renderer/shell.js",["collectAnalysisOptions","applyAnalysisOptions"],{elements});
 applyAnalysisOptions({chord_engine:"sheetsage2-refined",sheetsage_grid:"model"});
 assert.equal(collectAnalysisOptions().sheetsage_grid,"model");
 assert.equal(elements.sheetsageGridInput.disabled,false);
 elements.chordEngineInput.value="chordmini";
 assert.equal(collectAnalysisOptions().sheetsage_grid,undefined);
 applyAnalysisOptions({chord_engine:"sheetsage2-refined"});
 assert.equal(collectAnalysisOptions().sheetsage_grid,undefined);
 assert.equal(elements.sheetsageGridInput.value,"measured");
 applyAnalysisOptions({});
 assert.equal(elements.sheetsageGridInput.disabled,true);
 assert.equal(collectAnalysisOptions().sheetsage_grid,undefined);
});

test("preset changes preserve optional lyrics engine, SheetSage grid resets when leaving SheetSage, and export selectors disable without chart",()=>{
 const elements=new Proxy({exportButtons:[{disabled:false}],saveSessionBtn:{disabled:false},saveSessionAsBtn:{disabled:false}}, {get(target,key){return target[key] ||= control();}});
 const xmlMode={disabled:false}, midiTrack={disabled:false};
 const state={audio:null,chart:null,isAnalyzing:false,drumBusy:false,melodyBusy:false,study:{busy:false}};
 const {applyAnalysisPreset,syncSheetSageGridControl,updateButtons}=loadScript("src/renderer/shell.js",["applyAnalysisPreset","syncSheetSageGridControl","updateButtons"],{
  elements,state,hasVocalStem:()=>false,updateKeyControlState(){},updateAudioPreviewState(){},
  document:{getElementById:id=>id==='musicxmlExportMode'?xmlMode:id==='midiExportTrack'?midiTrack:null}
 });
 elements.lyricsEngineInput.value="moss-music-8b";
 applyAnalysisPreset("piano");
 assert.equal(elements.lyricsEngineInput.value,"moss-music-8b");

 elements.chordEngineInput={value:"sheetsage2-refined",selectedOptions:[{disabled:true}]};
 elements.sheetsageGridInput.value="model";
 syncSheetSageGridControl();
 assert.equal(elements.sheetsageGridInput.disabled,true);
 elements.chordEngineInput.selectedOptions=[{disabled:false}];
 syncSheetSageGridControl();
 assert.equal(elements.sheetsageGridInput.disabled,false);
 elements.chordEngineInput.value="classic";
 syncSheetSageGridControl();
 assert.equal(elements.sheetsageGridInput.value,"measured");
 assert.equal(elements.sheetsageGridInput.disabled,true);

 updateButtons();
 assert.equal(xmlMode.disabled,true);
 assert.equal(midiTrack.disabled,true);
 state.chart={bars:[{chord:'C'}]};
 updateButtons();
 assert.equal(xmlMode.disabled,false);
 assert.equal(midiTrack.disabled,false);
});
