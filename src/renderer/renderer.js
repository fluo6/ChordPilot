// Desktop requires explicit selection of a saved session and its reviewed sidecar.
const midiTrackPicker = document.getElementById("midiExportTrack");
if (midiTrackPicker && typeof window.chordPilot.exportReviewedMelodyMidi === "function") {
  midiTrackPicker.add(new Option("Saved lead melody + reviewed pitch bends", "melody-with-contour"));
  midiTrackPicker.add(new Option("Saved detected tracks + reviewed pitch bends", "all-with-contour"));
  midiTrackPicker.add(new Option("Lead with edits + bends on unchanged notes", "melody-edited-with-contour"));
  midiTrackPicker.add(new Option("Tracks with edits + bends on unchanged notes", "all-edited-with-contour"));
  midiTrackPicker.add(new Option("Saved tracks + reviewed bends and drum velocity", "all-with-contour-and-drum-velocity"));
  midiTrackPicker.add(new Option("Saved tracks + reviewed bends, drum velocity and chart piano", "all-with-contour-and-drum-velocity-piano"));
  midiTrackPicker.add(new Option("Edited tracks + reviewed bends and drum velocity", "all-edited-with-contour-and-drum-velocity"));
  midiTrackPicker.add(new Option("Edited tracks + reviews and saved chart piano", "all-edited-with-contour-and-drum-velocity-piano"));
}
initializeChordDisplay();
initializeStudy();
elements.chooseBtn.addEventListener("click", chooseAudio);
elements.simplifyChordsInput.addEventListener("change", () => {
  renderBars();
  renderTimeline();
});
elements.analyzeBtn.addEventListener("click", event => openAnalysisSetup(event));
elements.openSessionBtn.addEventListener("click", openSession);
elements.saveSessionBtn.addEventListener("click", saveSession);
elements.saveSessionAsBtn.addEventListener("click", () => saveSession({ saveAs: true }));
elements.homeNewProjectBtn.addEventListener("click", () => chooseAudio({ newProject: true }));
elements.youtubeStartForm.addEventListener("submit", startFromYoutubeLink);
elements.homeOpenSessionBtn.addEventListener("click", openSession);
elements.homeGoSongBtn.addEventListener("click", () => openEditorPanel("analysis"));
elements.clearRecentBtn.addEventListener("click", () => {
  state.recentSessions = [];
  saveRecentSessions();
  renderHome();
});
elements.leftPaneToggle.addEventListener("click", toggleLeftPane);
elements.navItems.forEach((item) => {
  item.addEventListener("click", () => {
    if (item.dataset.view) {
      setView(item.dataset.view);
    } else if (item.dataset.editorView) {
      openEditorPanel(item.dataset.editorView);
    }
  });
});
elements.clearLogBtn.addEventListener("click", clearLog);
elements.masterVolumeInput.addEventListener("input", () => {
  state.masterVolume = Number(elements.masterVolumeInput.value);
  applyMasterVolume();
  applyStudyPlaybackSettings();
});
elements.arrangementMasterVolumeInput.addEventListener("input", () => {
  state.masterVolume = Number(elements.arrangementMasterVolumeInput.value);
  applyMasterVolume();
  applyStudyPlaybackSettings();
});
elements.playbackRateInput.addEventListener("change", () => {
  state.playbackRate = Number(elements.playbackRateInput.value) || 1;
  applyPlaybackRate();
  applyStudyPlaybackSettings();
});
elements.arrangementPlaybackRateInput.addEventListener("change", () => {
  state.playbackRate = Number(elements.arrangementPlaybackRateInput.value) || 1;
  applyPlaybackRate();
  applyStudyPlaybackSettings();
});
elements.metronomeEnabledInput.addEventListener("change", () => setMetronomeEnabled(elements.metronomeEnabledInput.checked));
elements.metronomeRateInput.addEventListener("change", () => setMetronomeRate(elements.metronomeRateInput.value));
elements.metronomeVolumeInput.addEventListener("input", () => setMetronomeVolume(elements.metronomeVolumeInput.value));
elements.audioPlayer.addEventListener("timeupdate", () => {
  updateActiveBarFromPlayback();
  syncStemTimes({ isSeek: false });
  updatePlayhead();
});
elements.audioPlayer.addEventListener("seeking", () => resetMetronomeSchedule());
elements.audioPlayer.addEventListener("waiting", () => {
  cancelPendingMetronomeTicks();
  pauseStems();
});
elements.audioPlayer.addEventListener("playing", () => {
  startMetronome();
  if (!elements.audioPlayer.paused && !isSourcePlaybackMode()) playStems();
});
elements.audioPlayer.addEventListener("seeked", () => {
  settleStemSeek();
  updateActiveBarFromPlayback();
  updatePlayhead();
  resetMetronomeSchedule();
  startMetronome();
});
elements.audioPlayer.addEventListener("play", () => {
  if (elements.audioPlayer.paused) return;
  if (typeof stopStudyPlayback === "function") stopStudyPlayback();
  if(typeof stopTranscriptionListen==='function') stopTranscriptionListen();
  updateActiveBarFromPlayback();
  updatePlayhead();
  startMetronome();
  if (isSourcePlaybackMode()) {
    pauseStems();
    elements.audioPlayer.muted = false;
  } else {
    playStems();
  }
});
elements.audioPlayer.addEventListener("loadedmetadata", () => {
  renderStudy();
  updatePlayhead();
  resetMetronomeSchedule();
});
elements.timelineViewport.addEventListener("scroll", updatePlayhead);
elements.timelineViewport.addEventListener("wheel", handleTimelineWheel, { passive: false });
elements.arrangementResizeHandle.addEventListener("pointerdown", startArrangementResize);
window.addEventListener("resize", () => {
  applyDetailPaneWidth();
  applyTimelineZoom({ render: true });
});
window.addEventListener("keydown", handleKeyboardShortcut);
window.addEventListener("click", (event) => {
  if (!elements.chordSuggestion.contains(event.target)) {
    hideChordSuggestion();
  }
});
elements.audioPlayer.addEventListener("pause", () => {
  if (!elements.audioPlayer.paused) return;
  pauseStems();
  applyStemMix();
  stopMetronome();
  updateTimelineTransportInfo();
});
elements.addBarBtn.addEventListener("click", addBar);
elements.duplicateBarBtn.addEventListener("click", duplicateBar);
elements.splitBarBtn.addEventListener("click", splitBar);
elements.mergeBarBtn.addEventListener("click", mergeBar);
elements.splitChordEventBtn.addEventListener("click", splitSelectedChordEvent);
elements.mergeChordEventsBtn.addEventListener("click", mergeSelectedChordEvents);
elements.deleteBarBtn.addEventListener("click", deleteBar);
elements.reanalyzeChordsBtn.addEventListener("click", () => reanalyzeSection("chords"));
elements.reanalyzeLyricsBtn.addEventListener("click", () => reanalyzeSection("lyrics"));
elements.reanalyzeAllBtn.addEventListener("click", () => reanalyzeSection("all"));
elements.analyzeDrumsBtn.addEventListener('click', () => hasDrumStem() ? analyzeDrums() : prepareDrumStems());
elements.analyzeMelodyBtn.addEventListener('click',()=>hasVocalStem()?analyzeMelody():prepareMelodyStems());
elements.keyNativeBtn.addEventListener("click", () => changeKeyWithAudioPreview(resetChartKeyToDetected));
elements.arrangementKeyNativeBtn.addEventListener("click", () => changeKeyWithAudioPreview(resetChartKeyToDetected));
elements.applyAudioPreviewBtn.addEventListener("click", applyAudioPreview);
elements.resetAudioPreviewBtn.addEventListener("click", resetAudioPreview);
elements.exportButtons.forEach((button) => {
  button.addEventListener("click", () => exportChart(button.dataset.export));
});

const savedClickTools = document.getElementById("savedClickTools");
if (savedClickTools && typeof window.chordPilot.exportSavedClick === "function") {
  savedClickTools.hidden = false;
  document.getElementById("savedClickExport").addEventListener("click", async () => {
    const finish = beginLoading("Exporting saved click guide...");
    try {
      const result = await window.chordPilot.exportSavedClick(document.getElementById("savedClickGrouping").value);
      setStatus(result ? "Exported click WAV. Import it at source time zero." : "Click export cancelled");
    } catch (error) {
      setStatus(error.message);
      showErrorDialog("Click export error", error.message);
    } finally { finish(); }
  });
}

const cancelVocalGeneration = document.getElementById("cancelVocalGeneration");
let vocalGenerationAttempt = 0;
if (cancelVocalGeneration && typeof window.chordPilot.cancelVocalGeneration === "function") {
  cancelVocalGeneration.addEventListener("click", async () => {
    cancelVocalGeneration.disabled = true;
    const attempt = vocalGenerationAttempt;
    const stillWorking = () => attempt === vocalGenerationAttempt && !cancelVocalGeneration.hidden;
    try {
      if (await window.chordPilot.cancelVocalGeneration()) {
        if (stillWorking()) elements.loadingText.textContent = "Stopping after the current processing step...";
      } else if (stillWorking()) cancelVocalGeneration.disabled = false;
    } catch (error) {
      if (stillWorking()) {
        elements.loadingText.textContent = `Could not request cancellation: ${error.message}`;
        cancelVocalGeneration.disabled = false;
      }
    }
  });
}
const vocalPairControls = [
  ["importVocalPair", "Verifying and copying the prepared vocal pair..."],
  ["generateVocalPair", "Separating vocals offline on CPU. This can take a few minutes..."],
].map(([method, message]) => ({ method, message, button: document.getElementById(method) }))
  .filter(({ method, button }) => button && typeof window.chordPilot[method] === "function");
for (const { method, message, button } of vocalPairControls) {
  button.hidden = false;
  button.addEventListener("click", async () => {
    for (const control of vocalPairControls) control.button.disabled = true;
    const finish = beginLoading(message);
    const cancelButton = method === "generateVocalPair" && typeof window.chordPilot.cancelVocalGeneration === "function"
      ? cancelVocalGeneration : null;
    if (cancelButton) {
      vocalGenerationAttempt += 1;
      cancelButton.hidden = false;
      cancelButton.disabled = false;
    }
    try {
      const result = await window.chordPilot[method]();
      setStatus(result ? `Session copy saved: ${result.path}. Open that copy to use the isolated vocals.` : method === "importVocalPair" ? "Vocal pair import cancelled" : "Vocal pair generation cancelled");
    } catch (error) {
      setStatus(error.message);
      showErrorDialog("Vocal pair error", error.message);
    } finally {
      if (cancelButton) cancelButton.hidden = true;
      for (const control of vocalPairControls) control.button.disabled = false;
      finish();
    }
  });
}

const drumVelocityControls = [
  ["prepareDrumVelocityReview", "prepareDrumVelocityReview", "Preparing drum review template..."],
  ["reviewedDrumVelocityExport", "exportReviewedDrumVelocity", "Exporting reviewed drum velocities..."],
].map(([id,method,message]) => ({button:document.getElementById(id),method,message}))
 .filter(({button,method}) => button && typeof window.chordPilot[method] === "function");
for (const {button,method,message} of drumVelocityControls) {
  button.hidden = false;
  button.addEventListener("click", async () => {
    for (const control of drumVelocityControls) control.button.disabled = true;
    const finish = beginLoading(message);
    const preparing = method === "prepareDrumVelocityReview";
    try {
      const result = await window.chordPilot[method]();
      if (preparing) {
        setStatus(result ? `Saved review template with ${result.eligible_attacks} drum hits. Fill in reviewed values; leave the rest as null.`
          : "Drum review template cancelled");
      } else {
        setStatus(result ? `Exported MIDI with ${result.reviewed_attacks} reviewed drum hits.` : "Drum velocity export cancelled");
      }
    } catch (error) {
      setStatus(error.message);
      showErrorDialog(preparing ? "Drum review template error" : "Drum velocity export error", error.message);
    } finally {
      for (const control of drumVelocityControls) control.button.disabled = false;
      finish();
    }
  });
}

[elements.titleInput, elements.tempoInput, elements.timeInput].forEach((input) => {
  input.addEventListener("input", () => {
    syncMetaToState();
    resetMetronomeSchedule();
    renderTimeline();
    renderChartPreview();
  });
});
elements.keyInput.addEventListener("change", () => {
  changeKeyWithAudioPreview(() => setChartTargetKey(elements.keyInput.value));
});
elements.arrangementKeyInput.addEventListener("change", () => {
  changeKeyWithAudioPreview(() => setChartTargetKey(elements.arrangementKeyInput.value));
});
elements.tuningReferenceInput.addEventListener("input", () => setTuningReferenceHz(elements.tuningReferenceInput.value));
elements.tuningResetBtn.addEventListener("click", () => setTuningReferenceHz(440));
elements.analysisPresetInput.addEventListener("change", () => applyAnalysisPreset(elements.analysisPresetInput.value));
elements.rhythmEngineInput.addEventListener('change', updateChordTimingControlState);
elements.chordTimingInput.addEventListener("change", () => {
  updateChordTimingControlState();
  updateAnalysisPresetState();
});
[elements.chordGridInput, elements.chordStabilityInput, elements.tailReductionInput,
  elements.tailHalfLifeInput, elements.overtoneWeightingInput].forEach((input) => {
  input.addEventListener("input", updateAnalysisPresetState);
});
updateAnalysisPresetState();
elements.chartRendererInput.addEventListener("change", () => {
  state.chartRenderer = elements.chartRendererInput.value || "ireal";
  state.reviewKind=null;
  renderChartPreview();
});
elements.barsPerLineInput.addEventListener('change', () => {
  if (state.chartRenderer === 'spreadsheet') {
    state.spreadsheetChart = spreadsheetChartSettings({...state.spreadsheetChart,barsPerLine:elements.barsPerLineInput.value});
    elements.spreadsheetCopyStatus.textContent = '';
  } else state.barsPerLine = Number(elements.barsPerLineInput.value) === 2 ? 2 : 4;
  renderChartPreview();
});
initializeSpreadsheetChart();
elements.chartAutoFollowInput.addEventListener('change', () => {
  state.chartAutoFollow = elements.chartAutoFollowInput.checked;
  resumeChartFollow();
});
elements.chartResumeFollowBtn.addEventListener('click', resumeChartFollow);

elements.detailSectionInput.addEventListener("input", () => updateSelectedBarFromDetail("section", elements.detailSectionInput.value));
elements.detailChordInput.addEventListener("change", () => updateSelectedBarFromDetail("chord", elements.detailChordInput.value));
elements.detailChordEditBtn.addEventListener("click", () => setDetailChordEditing(true));
elements.detailKeySignatureInput.addEventListener("change", () => {
  state.notationUseKeySignature = elements.detailKeySignatureInput.checked;
  updateDetailPane();
  if (["bass", "melody"].includes(state.chartRenderer)) renderChartPreview();
});
elements.detailChordInput.addEventListener("blur", () => setDetailChordEditing(false));
elements.detailChordInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") { event.preventDefault(); elements.detailChordInput.blur(); }
});
elements.detailStartInput.addEventListener("change", () => updateSelectedBarFromDetail("start", elements.detailStartInput.value));
elements.detailRepeatStartInput.addEventListener("change", () => updateSelectedBarFromDetail("repeat_start", elements.detailRepeatStartInput.checked));
elements.detailRepeatEndInput.addEventListener("input", () => updateSelectedBarFromDetail("repeat_end", elements.detailRepeatEndInput.value));
elements.detailLyricsInput.addEventListener("input", () => updateSelectedBarFromDetail("lyrics", elements.detailLyricsInput.value));
elements.detailNotesInput.addEventListener("input", () => updateSelectedBarFromDetail("notes", elements.detailNotesInput.value));
elements.timelineZoomInput.addEventListener("input", () => setTimelineZoom(elements.timelineZoomInput.value));
elements.waveformGainInput.addEventListener('change', () => setWaveformView('gain', elements.waveformGainInput.value));
elements.trackHeightZoomInput.addEventListener('change', () => setWaveformView('heightZoom', elements.trackHeightZoomInput.value));
elements.timelineFollowInput.addEventListener("change", () => setTimelineFollow(elements.timelineFollowInput.checked));
elements.zoomOutBtn.addEventListener("click", () => setTimelineZoom(state.timelineZoom - 0.5));
elements.zoomInBtn.addEventListener("click", () => setTimelineZoom(state.timelineZoom + 0.5));
elements.zoomFitBtn.addEventListener("click", () => {state.timelineFit=true;applyTimelineZoom({render:true});});
elements.collapseToggles.forEach((button) => {
  button.addEventListener("click", () => toggleSection(button));
});

setupDetailSections();
loadRecentSessions();
setupTooltips();
applyMasterVolume();
applyPlaybackRate();
applyMetronomeSettings();
syncTimelineFollowControl();
applyDetailPaneWidth();
renderMeta();
renderBars();
setView("home");
updateTimelineTransportInfo();

function loadBuildInfo() {
  if (typeof fetch === "function") {
    fetch("/api/version")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data || !data.version) return;
        const formattedDate = data.builtAt ? data.builtAt.replace("T", " ").replace(/\.\d+Z$/, " UTC").replace(/Z$/, " UTC") : "";
        const label = formattedDate ? `v${data.version} • Built ${formattedDate}` : `v${data.version}`;
        if (elements.appBuildInfo) elements.appBuildInfo.textContent = label;
        if (elements.homeBuildInfo) elements.homeBuildInfo.textContent = `Version ${data.version}${formattedDate ? ` • Built ${formattedDate}` : ""}`;
        if (elements.helpBuildInfo) elements.helpBuildInfo.textContent = `Version ${data.version}${formattedDate ? ` • Built ${formattedDate}` : ""}`;
      })
      .catch(() => {});
  }
}

function checkInitialQueueState() {
  if (typeof fetch === "function") {
    fetch("/api/health")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data?.queue?.active > 0) {
          const label = data.queue.label || "Analysis running in backend...";
          // A health snapshot may describe another tab or an already-finished job.
          // Keep it visible in the log without claiming a local operation.
          appendLog(`backend: queue was active on opening (${label})`);
        }
      })
      .catch(() => {});
  }
}
// Electron loads this renderer from a file; these endpoints belong to the web server.
if (location.protocol === "http:" || location.protocol === "https:") {
  loadBuildInfo();
  checkInitialQueueState();
}

window.chordPilot.onBackendLog((message) => {
  appendLog(message);
});
