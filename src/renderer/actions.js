// Web jobs can be abandoned without keeping the next song's controls
// locked behind a queued fetch. Native retains the existing single-job gate.
let rendererAnalysisOwner=null;
function beginRendererAnalysisJob() {
  const controller=window.chordPilot.isWebRuntime&&typeof AbortController!=="undefined"?new AbortController():null;
  const owner={controller, args:controller?[{signal:controller.signal}]:[]};
  rendererAnalysisOwner=owner;return owner;
}
function rendererAnalysisCurrent(owner) { return !owner||rendererAnalysisOwner===owner; }
function endRendererAnalysisJob(owner) {
  if(!rendererAnalysisCurrent(owner))return false;
  rendererAnalysisOwner=null;return true;
}
function abandonRendererAnalysis() {
  if(typeof window==="undefined"||!window.chordPilot?.isWebRuntime)return;
  if(typeof abandonPrototypeTargets==="function")abandonPrototypeTargets();
  const owner=rendererAnalysisOwner;
  if(!owner?.controller)return;
  rendererAnalysisOwner=null;owner.controller.abort();
  state.drumBusy=false;state.melodyBusy=false;
  setAnalysisActive(false);
}
function stopMasterTransport() {
  elements.audioPlayer.pause?.();
  if (typeof pauseStems === "function") pauseStems();
  if (typeof stopMetronome === "function") stopMetronome();
}

function loadMasterAudio(url, time = 0) {
  const master = elements.audioPlayer;
  master.src = url;
  // Finish resetting the old decoder before assigning the new default seek.
  master.load?.();
  master.currentTime = Math.max(0, Number(time) || 0);
}

function startProjectWithAudio(audio, statusText = "Audio loaded") {
  abandonRendererAnalysis();
  invalidateAudioPreviewRequest();
  if(typeof stopTranscriptionListen==='function') stopTranscriptionListen();
  state.sessionPath = null;
  if (typeof resetStudyState === "function") resetStudyState();
  state.audio = audio;
  state.unlinkedSourceTime = null;
  if (elements.analysisStartInput) elements.analysisStartInput.value = 0;
  for (const [id, value] of [["chordEngineInput","classic"],["sheetsageGridInput","measured"],["notesEngineInput","classic"],["drumEngineInput","classic"],["lyricsEngineInput","whisper"]]) {
    if (elements[id]) elements[id].value = value;
  }
  if (typeof syncSheetSageGridControl === "function") syncSheetSageGridControl();
  if (typeof document !== "undefined" && typeof document.getElementById === "function") {
    const xmlMode = document.getElementById("musicxmlExportMode");
    if (xmlMode) xmlMode.value = "chords";
    const midiTrack = document.getElementById("midiExportTrack");
    if (midiTrack) midiTrack.value = "all";
  }
  state.chart = null;
  state.audioPreview = null;
  state.audioPreviewBusy = false;
  state.tuningReferenceHz = 440;
  state.selectedIndex = -1;
  state.activeIndex = -1;
  stopMasterTransport();
  clearStems();
  updateProjectIdentity();
  loadMasterAudio(audio.url);
  applyPlaybackRate();
  elements.analyzeBtn.disabled = Boolean(state.isAnalyzing);
  renderMeta();
  renderSourceInfo();
  renderBars();
  renderTimeline();
  openEditorPanel("arrange");
  renderHome();
  addJob(`Project created: ${audio.name}`, "done");
  setStatus(statusText);
}

function sourceNeedsRelink() {
  return hasChart() && (!state.audio?.url || !state.audio?.path || state.audio.exists === false);
}

function savedAudioFingerprint(audio, chart) {
  return [audio?.content_sha256, chart?.structure?.analysis?.source_hash]
    .find(value => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value));
}

function isOriginalSourceUnverified(error) {
  return error?.code === "SOURCE_UNVERIFIED" || /The original recording changed or is unavailable\. Relink the original recording\./i.test(String(error?.message || ""));
}

// Preserve saved music and source-clock position while disconnecting the
// recording that just failed verification. Do not clear the saved stem mix.
function markOriginalSourceUnverified() {
  if (!state.audio || state.audio.exists === false) return;
  invalidateAudioPreviewRequest();
  state.unlinkedSourceTime ??= (Number(elements.audioPlayer.currentTime) || 0) * (Number(state.audioPreview?.tempoRate) || 1);
  const wasPreview = Boolean(state.audioPreview);
  state.audio.exists = false;
  state.audio.url = "";
  state.audioPreview = null;
  elements.audioPlayer.pause();
  if (typeof pauseStems === "function") pauseStems();
  if (typeof stopStudyPlayback === "function") stopStudyPlayback();
  if (typeof stopTranscriptionListen === "function") stopTranscriptionListen();
  if (typeof stopMetronome === "function") stopMetronome();
  elements.audioPlayer.removeAttribute("src");
  elements.audioPlayer.load?.();
  if (wasPreview) renderStems(state.chart?.stems);
  elements.analyzeBtn.disabled = true;
  updateProjectIdentity("Original recording unverified; relink audio.");
  updateAudioPreviewState();
  if (typeof renderBars === "function") renderBars();
  if (typeof renderStudy === "function") renderStudy();
  if (typeof updateButtons === "function") updateButtons();
}

function captureProjectScope() {
  if (typeof state === "undefined") return () => true;
  const { audio, chart, sessionPath } = state;
  return () => state.audio === audio && state.chart === chart && state.sessionPath === sessionPath;
}

let projectOpenRequest = 0;
function captureProjectOpenScope() {
  const request = ++projectOpenRequest;
  const current = captureProjectScope();
  return () => request === projectOpenRequest && current();
}

async function chooseAudio({ newProject = false } = {}) {
  const chart = state.chart, oldSession = state.sessionPath;
  const current = captureProjectOpenScope();
  const relink = !newProject && sourceNeedsRelink();
  const fingerprint = relink && savedAudioFingerprint(state.audio, state.chart);
  const finishLoading = beginLoading(relink ? "Choose the original recording..." : "Choosing audio...");
  try {
    if (relink) {
      const linked = await relinkAudioSourceForPreview(current);
      if (!linked || state.chart !== chart || state.audio !== linked || state.sessionPath !== oldSession) return;
      renderMeta();
      renderBars();
      renderStems(state.chart.stems);
      if (typeof renderStudy === "function") renderStudy();
      renderHome();
      setStatus(fingerprint ? "Original recording relinked; saved chart and studies retained." :
        "Audio relinked; saved chart and studies retained. No saved fingerprint: verify the recording and timing.");
      return;
    }
    const audio = await window.chordPilot.chooseAudio();
    if (!audio || !current()) return;

    elements.loadingText.textContent = "Loading audio...";
    startProjectWithAudio(audio);
  } catch (error) {
    if (current()) {
      setStatus(error.message);
      showErrorDialog("Open Audio Error", error.message);
    }
  } finally {
    finishLoading();
  }
}

async function startFromYoutubeLink(event) {
  event?.preventDefault();
  if (elements.youtubeStartBtn.disabled) return;
  const url = elements.youtubeUrlInput.value.trim();
  if (!url) {
    setStatus("Paste a YouTube link first");
    elements.youtubeUrlInput.focus();
    return;
  }

  const current = captureProjectOpenScope();
  const finishLoading = beginLoading("Preparing YouTube download...");
  let applying = false;

  try {
    elements.youtubeStartBtn.disabled = true;
    if (elements.youtubeSourceHint) elements.youtubeSourceHint.textContent = "Checking YouTube tools...";
    setStatus("Downloading YouTube audio...");
    clearLog();
    const audio = await window.chordPilot.downloadYoutubeAudio(url);
    if (!current()) return;
    if (!audio) {
      if (elements.youtubeSourceHint) elements.youtubeSourceHint.textContent = "Setup cancelled. Click Start From Link when you’re ready.";
      setStatus("YouTube setup cancelled");
      return;
    }
    applying = true;
    startProjectWithAudio(audio, "YouTube audio loaded");
    elements.youtubeUrlInput.value = "";
    if (elements.youtubeSourceHint) elements.youtubeSourceHint.textContent = "Downloads audio as MP3, then opens it as a new project.";
  } catch (error) {
    if (!applying && !current()) return;
    if (elements.youtubeSourceHint) elements.youtubeSourceHint.textContent = "Download failed.";
    const message = String(error.message || "YouTube download failed.").replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
    setStatus(message);
    showErrorDialog("YouTube Download Error", message);
  } finally {
    elements.youtubeStartBtn.disabled = false;
    finishLoading();
    if (!applying && !current() && elements.youtubeSourceHint) elements.youtubeSourceHint.textContent = "Downloads audio as MP3, then opens it as a new project.";
  }
}

async function relinkAudioSourceForPreview(stillCurrent = () => true) {
  const audio = await window.chordPilot.chooseAudio();
  if (!stillCurrent()) return false;
  if (!audio) {
    setStatus("Original recording not linked.");
    return false;
  }
  const expectedHash = savedAudioFingerprint(state.audio, state.chart);
  if (expectedHash && audio.content_sha256?.toLowerCase() !== expectedHash.toLowerCase()) {
    setStatus("The chosen audio does not match the saved recording fingerprint. Choose the original recording or open a new project.");
    return false;
  }
  const linkedAudio = { ...(state.audio || {}), ...audio, exists: true, sourceMismatch: false };
  // Relink swaps file identity, not musician-authored song details.
  for (const field of ["title", "artist", "album", "genre", "date", "track", "comment", "metadataSource"]) {
    if (typeof state.audio?.[field] === "string") linkedAudio[field] = state.audio[field];
  }
  if (state.audio?.metadataSource === "MusicBrainz" && /^https:\/\/coverartarchive\.org\/release\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/front-250$/i.test(state.audio.coverUrl || "")) {
    linkedAudio.coverUrl = state.audio.coverUrl;
  }
  // In the browser a new upload has a new server-owned ID. A saved session
  // can carry live stems even when its original source file is missing.
  if (state.sessionPath && (state.chart?.stems?.ok || expectedHash) && window.chordPilot.relinkSavedStems) {
    try {
      await window.chordPilot.relinkSavedStems(state.sessionPath, audio.path, { verifyOnly: !state.chart?.stems?.ok });
    } catch (error) {
      if (!stillCurrent()) return false;
      if (/does not match the saved recording fingerprint/i.test(error.message)) {
        setStatus("Could not safely relink: the recording does not match the saved fingerprint. Choose the original recording.");
        return false;
      }
      // Only a prepared-take conflict comes after successful source checks.
      // An upload hash alone cannot prove the file is still the same.
      if (error.code !== "STEM_TAKE_EXISTS" && error.message !== "The chosen recording already has a prepared take.") {
        setStatus("Could not safely relink. Check that the original recording and saved session are available, then try again.");
        return false;
      }
      if (typeof appendLog === "function") appendLog("stems: saved take could not be restored; prepare stems again for analysis.");
    }
    if (!stillCurrent()) return false;
  }
  // Only an accepted desktop relink should carry this chart's registered stems forward.
  if (window.chordPilot.relinkStudySources) {
    try {
      const verified = await window.chordPilot.relinkStudySources(state.chart?.stems?.ok ? state.audio?.path : null, audio.path);
      if (!stillCurrent()) return false;
      if (verified === false) {
        setStatus("Could not safely relink. Choose the original recording again.");
        return false;
      }
    } catch (_error) {
      if (stillCurrent()) setStatus("Could not safely relink. The selected recording may have changed; choose it again.");
      return false;
    }
  }
  const sourceTime = state.unlinkedSourceTime ??
    (elements.audioPlayer.currentTime || 0) * (Number(state.audioPreview?.tempoRate) || 1);
  abandonRendererAnalysis();
  state.audio = linkedAudio;
  // Restore full-mix lyrics (e.g. untimed MOSS or full-mix Whisper) when the
  // verified original recording bytes match the saved lyric source receipt.
  if (state.chart?.lyrics?.source === "full mix" && state.chart.lyrics.stale
      && typeof state.chart.lyrics.source_content_sha256 === "string"
      && typeof linkedAudio.content_sha256 === "string"
      && /^[a-f0-9]{64}$/i.test(linkedAudio.content_sha256)
      && state.chart.lyrics.source_content_sha256.toLowerCase() === linkedAudio.content_sha256.toLowerCase()) {
    state.chart.lyrics = { ...state.chart.lyrics, stale: false };
  }
  state.unlinkedSourceTime = null;
  state.audioPreview = null;
  stopMasterTransport();
  loadMasterAudio(audio.url, sourceTime);
  elements.analyzeBtn.disabled = Boolean(state.isAnalyzing);
  updateProjectIdentity("Source audio linked.");
  renderSourceInfo();
  if (!expectedHash && typeof appendLog === "function") appendLog("source: legacy recording relinked without a saved fingerprint; verify the source clock and timing.");
  return linkedAudio;
}

let audioPreviewRequest = 0;
let pendingPreviewController=null;
function invalidateAudioPreviewRequest() {
  audioPreviewRequest++;
  pendingPreviewController?.abort();pendingPreviewController=null;
  if(state.audioPreviewBusy){
    state.audioPreviewBusy=false;
    if(typeof updateAudioPreviewState==="function")updateAudioPreviewState();
  }
}

async function applyAudioPreview(options = {}) {
  const sourceMissing = !state.audio?.path || state.audio.exists === false;
  if (options.silentMissingSource && sourceMissing) {
    setStatus("Chart transposed; source audio is unavailable for preview.");
    return;
  }
  if (!hasChart()) {
    setStatus("Choose audio and analyze a chart first");
    return;
  }

  syncMetaToState();
  ensureChartKeyState(state.chart);
  ensureChartTempoState(state.chart);
  const chartSemitones = Number(state.chart.key_offset) || 0;
  const semitones = chartSemitones + tuningSemitones();
  const tempoRate = audioTempoRate();

  if (!sourceMissing && Math.abs(semitones) < 0.001 && Math.abs(tempoRate - 1) < 0.001) {
    resetAudioPreview();
    setStatus("Already using original key, standard tuning, and tempo");
    return;
  }

  invalidateAudioPreviewRequest();
  let request=audioPreviewRequest;
  const controller=window.chordPilot.isWebRuntime&&typeof AbortController!=="undefined"?new AbortController():null;
  pendingPreviewController=controller;
  const audio = state.audio, chart = state.chart;
  const inputStems = audioPreviewStemSources(chart);
  const identity = audioPreviewStemIdentity;
  const inputs = identity(inputStems);
  const sameProject = () => request === audioPreviewRequest && state.audio === audio && state.chart === chart;
  const sameInputs = () => sameProject() && (Number(chart.key_offset) || 0) === chartSemitones
    && (Number(chart.key_offset) || 0) + tuningSemitones() === semitones && audioTempoRate() === tempoRate
    && identity(audioPreviewStemSources(chart)) === inputs;
  // Another source-dependent job can invalidate the original while the
  // encoder is finishing derived lanes. A verified relink is required.
  const current = () => sameInputs() && (sourceMissing || audio.exists !== false);
  const finishLoading = beginLoading("Rendering audio preview...");
  state.audioPreviewBusy = true;
  updateAudioPreviewState();
  setStatus("Rendering audio preview...");

  try {
    if (sourceMissing) throw Object.assign(new Error("Source audio is unavailable."), { code: "MEDIA_NOT_FOUND" });
    const result = await processAudioPreviewBundle(audio.path, inputStems, semitones, tempoRate, current, savedAudioFingerprint(audio, chart), controller?.signal);
    if (!current()) {
      if (sameProject()) setStatus("Preview inputs changed while encoding. Apply the preview again.");
      return;
    }
    const missingLane = typeof missingRestrictedPreviewStem === "function" ? missingRestrictedPreviewStem(chart.stems, result) : null;
    if (missingLane) {
      const message = `Preview not applied: no matching ${missingLane} stem. Your previous audio and mix are unchanged.`;
      setStatus(message);
      appendLog(`preview: ${message}`);
      return;
    }
    const previousPreviewTempo = Number(state.audioPreview?.tempoRate) || 1;
    const sourceTime = (elements.audioPlayer.currentTime || 0) * previousPreviewTempo;
    const resumePlayback = !elements.audioPlayer.paused;
    stopMasterTransport();
    state.audioPreview = result;
    loadMasterAudio(result.url, sourceTime / Math.max(0.001, tempoRate));
    renderStems(state.chart?.stems);
    if (typeof applyPlaybackRate === "function") applyPlaybackRate();
    else setMediaPlaybackRate(elements.audioPlayer, 1);
    if (resumePlayback) {
      try {
        await elements.audioPlayer.play();
      } catch (_error) {
        // The preview is ready even if Electron requires another play gesture.
      }
    }
    if (!current()) return;
    updateAudioPreviewState();
    const cents = tuningCents();
    const tuningText = Math.abs(cents) < 0.05 ? "A4 440 Hz" : `A4 ${state.tuningReferenceHz} Hz (${formatCents(cents)})`;
    setStatus(`Audio preview applied: ${chartSemitones > 0 ? "+" : ""}${chartSemitones} semitones, ${tuningText}, ${tempoRate.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}x tempo`);
  } catch (error) {
    if (!current()) return;
    if (isOriginalSourceUnverified(error)) {
      markOriginalSourceUnverified();
      request = audioPreviewRequest;
    }
    if (options.silentMissingSource && isMissingAudioPreviewSourceError(error)) {
      setStatus("Chart transposed; source audio is unavailable for preview.");
      return;
    }
    if (!options.relinkAttempted && isMissingAudioPreviewSourceError(error)) {
      state.audioPreviewBusy = true;
      updateAudioPreviewState();
      let linkedAudio;
      try {
        linkedAudio = await relinkAudioSourceForPreview(sameInputs);
      } catch (chooserError) {
        if (sameInputs()) {
          setStatus(chooserError.message);
          showErrorDialog("Audio Preview Error", chooserError.message);
        }
        return;
      }
      if (!linkedAudio || request !== audioPreviewRequest || state.audio !== linkedAudio || state.chart !== chart) return;
      if (typeof renderMeta === "function") renderMeta();
      if (typeof renderBars === "function") renderBars();
      if (typeof renderStems === "function") renderStems(state.chart?.stems);
      if (typeof renderStudy === "function") renderStudy();
      if (typeof renderHome === "function") renderHome();
      await applyAudioPreview({ ...options, relinkAttempted: true });
      return;
    }
    setStatus(error.message);
    showErrorDialog("Audio Preview Error", error.message);
  } finally {
    if(pendingPreviewController===controller)pendingPreviewController=null;
    if (sameProject()) {
      state.audioPreviewBusy = false;
      updateAudioPreviewState();
    }
    finishLoading();
  }
}

function audioPreviewStemSources(chart = state.chart) {
  if (!chart?.stems?.ok) return [];
  const { stems, extra_stems: extraStems } = chart.stems;
  return StemManifest.preferredRows([
    ...(Array.isArray(stems) ? stems : []), ...(Array.isArray(extraStems) ? extraStems : [])
  ]).filter(stem => stem.path && StemManifest.usable(stem)).map(stem => ({ ...stem }));
}

function audioPreviewStemIdentity(rows) {
  return JSON.stringify(rows.map(row=>[row.name,StemManifest.takeIdentity(row)]).sort((a,b)=>a[0].localeCompare(b[0])));
}
function invalidatePreviewForStemReplacement(before,after) {
  if(!state.audioPreviewBusy)return;
  const identity=bundle=>audioPreviewStemIdentity(audioPreviewStemSources({stems:bundle}));
  if(identity(before)!==identity(after))invalidateAudioPreviewRequest();
}

async function processAudioPreviewBundle(audioPath, stems, semitones, tempoRate, stillCurrent = () => true, expectedSourceHash, signal) {
  const options=signal?[{signal}]:[];
  const previewInputs = Array.isArray(stems) ? stems.filter((stem) => stem?.path) : [];
  const mixResult = await window.chordPilot.processAudio({ audioPath, semitones, tempoRate, expectedSourceHash },...options);
  if (!stillCurrent()) return mixResult;
  async function renderPreviewStem(stem) {
    try {
      const result = await window.chordPilot.processAudio({
        audioPath: stem.path,
        semitones,
        tempoRate,
        ...(stem.content_sha256 ? {expectedTrackHash:stem.content_sha256} : {})
      },...options);
      return {
        ...stem,
        id: result.id,
        path: result.path,
        url: result.url,
        source_path: stem.path,
        ...(stem.content_sha256 ? {source_content_sha256:stem.content_sha256} : {}),
        ...(stem.content_sha256 || result.content_sha256 ? {content_sha256:result.content_sha256} : {}),
        semitones: result.semitones,
        tempoRate: result.tempoRate
      };
    } catch (_error) {
      return null;
    }
  }
  const renderStems = async () => {
    const rendered = [];
    // Keep expanded manifests from spawning an unbounded number of encoders.
    for (let first = 0; stillCurrent() && first < previewInputs.length; first += 4) {
      rendered.push(...await Promise.all(previewInputs.slice(first, first + 4).map(renderPreviewStem)));
    }
    return rendered.filter(Boolean);
  };
  const completePreviewStems = await renderStems();
  if (completePreviewStems.length) {
    mixResult.stems = {
      ok: true,
      stems: completePreviewStems
    };
  }
  return mixResult;
}

function resetAudioPreview() {
  invalidateAudioPreviewRequest();
  if (!state.audio?.url || state.audio.exists === false) {
    return;
  }
  const request = audioPreviewRequest;
  const sameProject = captureProjectScope();
  state.audioPreviewBusy = false;
  const currentTime = elements.audioPlayer.currentTime || 0;
  const previewTempo = Number(state.audioPreview?.tempoRate) || 1;
  const resumePlayback = !elements.audioPlayer.paused;
  stopMasterTransport();
  state.audioPreview = null;
  loadMasterAudio(state.audio.url, currentTime * previewTempo);
  renderStems(state.chart?.stems);
  applyPlaybackRate();
  if (resumePlayback) {
    elements.audioPlayer.play().catch((error) => {
      if (error?.name !== "AbortError" && request === audioPreviewRequest && sameProject()) setStatus(error.message);
    });
  }
  updateAudioPreviewState();
  setStatus("Original audio restored");
}

function isMissingAudioPreviewSourceError(error) {
  const message = String(error?.message || error || "");
  return error?.code === "MEDIA_NOT_FOUND" || isOriginalSourceUnverified(error) || /Choose an audio file before applying audio preview/i.test(message);
}

function changeKeyWithAudioPreview(changeKey, previewAudio = applyAudioPreview) {
  if (state.audioPreviewBusy) {
    renderMeta();
    setStatus("Wait for the current audio transpose to finish");
    return false;
  }
  const changed = typeof changeKey === "function" && changeKey();
  if (!changed) {
    return false;
  }
  Promise.resolve(previewAudio({ silentMissingSource: true })).catch((error) => {
    if (isMissingAudioPreviewSourceError(error)) {
      setStatus("Chart transposed; source audio is unavailable for preview.");
      return;
    }
    setStatus(error.message);
    showErrorDialog("Audio Preview Error", error.message);
  });
  return true;
}

async function lookupSourceMetadata() {
  if (!state.audio?.path) {
    setStatus("Choose source audio first");
    return;
  }

  const current = captureProjectScope();
  const finishLoading = beginLoading("Looking up metadata online...");
  let applying = false;
  setStatus("Looking up source metadata online...");
  try {
    const result = await window.chordPilot.lookupMetadata(state.audio);
    if (!current()) return;
    if (!result) {
      setStatus("No online metadata match found");
      return;
    }

    applying = true;
    const previousAudioName = state.audio.name;
    state.audio = {
      ...state.audio,
      title: result.title || state.audio.title,
      artist: result.artist || state.audio.artist,
      album: result.album || state.audio.album,
      date: result.date || state.audio.date,
      coverUrl: result.coverUrl || state.audio.coverUrl,
      metadataSource: result.metadataSource || "Online lookup",
      metadataUrl: result.metadataUrl || "",
      matchScore: result.matchScore
    };

    if (state.chart && (!state.chart.title || state.chart.title === "Untitled" || state.chart.title === previousAudioName)) {
      state.chart.title = state.audio.title || state.chart.title;
    }

    renderMeta();
    renderSourceInfo();
    updateProjectIdentity();
    renderHome();
    setStatus(`Metadata set from ${state.audio.metadataSource}`);
  } catch (error) {
    if (!applying && !current()) return;
    setStatus(error.message);
    showErrorDialog("Metadata Error", error.message);
  } finally {
    finishLoading();
  }
}

// A full or chord-only refresh can replace the chart while the user visits
// other workspaces. The title is safe to carry into any new measure grid.
function chartRefreshContent(chart) {
  return JSON.stringify({ ...chart, title: undefined });
}

async function analyzeAudio(settings = {}) {
  if (!state.audio?.path || state.audio.exists === false || state.isAnalyzing || state.drumBusy || state.melodyBusy || state.study?.busy) {
    return;
  }

  const requireStems = Boolean(settings.requireStems);
  if (requireStems) {
    elements.analysisModeInput.value = "high-quality";
  }

  const mode = elements.analysisModeInput.value;
  const previousChart = state.chart, sourceAudio = state.audio;
  let committedChart;

  setStatus("Analyzing...");
  clearLog();
  openEditorPanel("log");
  appendLog(`app: analyzing ${state.audio.name} (${mode})`);
  const job = addJob(`Analyzing ${state.audio.name} (${mode})`, "running");
  const owner=beginRendererAnalysisJob();
  setAnalysisActive(true, `Analyzing ${state.audio.name}...`);

  try {
    const options = collectAnalysisOptions();
    if (settings.external) {
      for (const slot of ['chord_engine','notes_engine','drum_engine','lyrics_engine','sheetsage_grid']) delete options[slot];
      Object.assign(options,settings.external);
    }
    if (previousChart && ['chord_engine','notes_engine','drum_engine','lyrics_engine'].some(slot=>options[slot] && !['classic','whisper','faster-whisper'].includes(options[slot]))) {
      throw Error('Open the recording in a new session before running optional engines. Your current chart was retained.');
    }
    options.require_stems = requireStems;
    appendLog(`options: key ${options.known_key || "auto"}, bpm ${options.min_bpm}-${options.max_bpm}, beat offset ${options.beat_offset}s, chroma ${options.chroma_low_hz}-${options.chroma_high_hz}Hz, alternatives ${options.chord_alternatives}, chord source ${options.chord_source}, simplify ${options.simplify_chords ? "on" : "off"}, lyrics ${options.lyrics_enabled ? `${options.lyrics_model}/${options.lyrics_language || "auto"}` : "off"}`);
    const submittedContent = chartRefreshContent(previousChart);
    const result = await window.chordPilot.analyze(sourceAudio.path, mode, options, savedAudioFingerprint(sourceAudio, state.chart),...owner.args);
    if (!rendererAnalysisCurrent(owner)){finishJob(job,"Analysis cancelled after changing project");return;}
    if (state.audio !== sourceAudio || state.chart !== previousChart || sourceAudio.exists === false) {
      finishJob(job, `Analysis finished for the previous session: ${sourceAudio.name}`);
      return;
    }
    if (chartRefreshContent(previousChart) !== submittedContent) {
      throw Error("The chart changed during analysis. Your edits were retained; run again to refresh.");
    }
    if (previousChart?.title) result.title = previousChart.title;
    preserveDrumAnalysis(result, previousChart, state.audio?.content_sha256);
    preserveMelodyAnalysis(result, previousChart, state.audio?.content_sha256);
    preserveModelTracks(result, previousChart, state.audio);
    if(typeof SongStructure!=='undefined'){SongStructure.bindSource(result,sourceAudio.path);SongStructure.preserve(result,previousChart);}
    invalidateAudioPreviewRequest();
    state.chart = result;
    committedChart = result;
    ensureChartKeyState(state.chart);
    ensureChartTempoState(state.chart);
    state.selectedIndex = state.chart.bars.length ? 0 : -1;
    state.selectedChordEventIndex = 0;
    state.activeIndex = state.selectedIndex;
    state.activeChordEventIndex = 0;
    // Restore source time and rebuild the mixer only once for the new chart.
    if (state.audioPreview && state.audio.url) {
      resetAudioPreview();
    } else {
      state.audioPreview = null;
      renderStems(state.chart.stems);
    }
    renderMeta();
    renderBars();
    const engine = state.chart.analysis_engine?.chords || "analysis complete";
    if (state.chart.analysis_engine?.cache) {
      appendLog(`cache: ${state.chart.analysis_engine.cache}`);
    }
    if (state.chart.lyrics?.ok) {
      appendLog(state.chart.lyrics.timing === "untimed" ? "lyrics: untimed MOSS reference (not aligned to bars)" : `lyrics: ${state.chart.lyrics.lines.length} reference lines from ${state.chart.lyrics.source}, language ${state.chart.lyrics.language || "auto"} (${state.chart.lyrics.language_mode || "detected"})`);
    } else if (state.chart.lyrics?.error) {
      appendLog(`lyrics: ${state.chart.lyrics.error}`);
      showErrorDialog("Lyrics Unavailable", state.chart.lyrics.error, "Chord and stem analysis completed, but lyric transcription could not finish.");
    }
    const gridNotice=typeof modelGridEndNotice==="function" ? modelGridEndNotice(state.chart) : "";
    if(gridNotice)appendLog(gridNotice);
    appendLog(`result: ${state.chart.bars.length} bars, key ${chartKeyText(state.chart)}, tempo ${state.chart.tempo}`);
    finishJob(job, `Analysis ready: ${state.chart.bars.length} bars`);
    renderHome();
    openEditorPanel("arrange");
    setStatus(`Draft ready: ${state.chart.bars.length} bars - ${engine}`);
  } catch (error) {
    if(!rendererAnalysisCurrent(owner)){finishJob(job,"Analysis cancelled after changing project");return;}
    appendLog(`error: ${error.message}`);
    finishJob(job, `Analysis failed: ${error.message}`, "error");
    if (state.audio === sourceAudio && (state.chart === previousChart || state.chart === committedChart)) {
      if (isOriginalSourceUnverified(error)) markOriginalSourceUnverified();
      setStatus(error.message);
      showErrorDialog("Analysis Error", error.message);
    }
  } finally {
    if(endRendererAnalysisJob(owner))setAnalysisActive(false);
  }
}

// Chord refresh changes measure ownership, not source-time model note streams.
// Keep the independent read-only evidence even when Classic no longer emits
// tracks, and label contradictory receipts historical rather than deleting it.
function preserveModelTracks(chart, previousChart, audio) {
  if (!Array.isArray(previousChart?.tracks) || !previousChart.tracks.length ||
      (Array.isArray(chart.tracks) && chart.tracks.length)) return;
  chart.tracks=previousChart.tracks.map(track=>{
    const actual=audio?.content_sha256;
    const verified=audio?.exists!==false && !audio?.sourceMismatch && typeof actual==='string' && /^[a-f0-9]{64}$/i.test(actual) ? actual : '';
    const match=StemManifest.fullMixTrackMatches?.(track,chart,verified);
    return match===false ? {...track,stale:true} : track;
  });
}

function preserveDrumAnalysis(chart, previousChart, audioHash) {
  if (!previousChart?.drums?.ok) return;
  const same = StemManifest.fullMixTrackMatches?.(previousChart.drums,chart,audioHash) ?? StemManifest.sameAnalysisTake(StemManifest.drumLane(previousChart.stems), StemManifest.drumLane(chart.stems));
  chart.drums = {...previousChart.drums, stale: Boolean(previousChart.drums.stale || !same)};
  preserveTrackReviews(chart, previousChart, "drums");
}

function applyAnalyzedChart(chart, options = {}) {
  invalidateAudioPreviewRequest();
  if(typeof SongStructure!=='undefined'){SongStructure.ensure(chart);SongStructure.bindSource(chart,state.audio?.path);}
  state.chart = chart;
  ensureChartKeyState(state.chart);
  ensureChartTempoState(state.chart);
  if (options.resetSelection !== false) {
    state.selectedIndex = state.chart.bars.length ? 0 : -1;
    state.selectedChordEventIndex = 0;
    state.activeIndex = state.selectedIndex;
    state.activeChordEventIndex = 0;
  } else {
    state.selectedIndex = Math.max(-1, Math.min(state.selectedIndex, state.chart.bars.length - 1));
    state.activeIndex = Math.max(-1, Math.min(state.activeIndex, state.chart.bars.length - 1));
  }
  if (state.audioPreview && state.audio?.url) {
    resetAudioPreview();
  } else {
    state.audioPreview = null;
    renderStems(state.chart.stems);
  }
  renderMeta();
  renderBars();
  renderHome();
  updateButtons();
}

async function runAnalysisWithOptions(options, loadingText, jobText, validateResult) {
  if (!state.audio?.path || state.audio.exists === false || state.isAnalyzing || state.drumBusy || state.melodyBusy || state.study?.busy) return null;
  const mode = elements.analysisModeInput.value;
  const sourceAudio = state.audio, sourceChart = state.chart;
  openEditorPanel("log");
  appendLog(`app: ${jobText} (${mode})`);
  const job = addJob(jobText, "running");
  const owner=beginRendererAnalysisJob();
  setAnalysisActive(true, loadingText || jobText || "Analyzing...");
  try {
    const result = await window.chordPilot.analyze(sourceAudio.path, mode, options, savedAudioFingerprint(sourceAudio, state.chart),...owner.args);
    if (!rendererAnalysisCurrent(owner)){finishJob(job,`${jobText} cancelled after changing project`);return null;}
    if (state.audio !== sourceAudio || state.chart !== sourceChart || sourceAudio.exists === false) {
      finishJob(job, `${jobText} finished for the previous session`);
      return null;
    }
    if (validateResult) validateResult(result);
    finishJob(job, `${jobText} ready`);
    return result;
  } catch (error) {
    if(!rendererAnalysisCurrent(owner)){finishJob(job,`${jobText} cancelled after changing project`);return null;}
    appendLog(`error: ${error.message}`);
    finishJob(job, `${jobText} failed: ${error.message}`, "error");
    if (state.audio === sourceAudio && state.chart === sourceChart) {
      if (isOriginalSourceUnverified(error)) markOriginalSourceUnverified();
      setStatus(error.message);
      showErrorDialog(`${jobText} Error`, error.message);
    }
    return null;
  } finally {
    if(endRendererAnalysisJob(owner))setAnalysisActive(false);
  }
}

function validLyricSourceInterval(line, duration) {
  return line && typeof line.text === "string" && line.text.trim()
    && Number.isFinite(line.start) && Number.isFinite(line.end)
    && line.start >= 0 && line.start < duration && line.end >= line.start && line.end <= duration;
}

function copyExistingLyricsToBars(result, previous) {
  const from = previous?.bars || [], to = result?.bars;
  if (!from.some(bar => bar.lyrics || bar.lyrics_source === "manual")) return;
  const fail = () => { throw Error("The new bar grid cannot safely place every saved lyric cue. The original chart was retained."); };
  if (!Array.isArray(to) || !to.length) fail();
  const copy = (target, bar) => {
    target.lyrics = bar.lyrics || "";
    target.lyrics_source = bar.lyrics_source || "";
    target.lyric_confidence = bar.lyric_confidence;
  };
  if (from.length === to.length && previous.duration === result.duration && from.every((b,i) => b.start === to[i].start)) {
    from.forEach((bar,i) => copy(to[i], bar));
    return;
  }
  // Manual and untimed legacy text belongs to a bar, not a measured onset.
  // Only move it to the same source-clock bar start; never snap to a neighbour.
  const ordered = bars => bars.every((b,i) => Number.isFinite(b.start) && (!i || b.start > bars[i-1].start));
  if (!ordered(from) || !ordered(to)) fail();
  const owner = (bars, duration, time) => {
    if (!Number.isFinite(duration) || time < bars[0].start || time >= duration) return -1;
    return bars.findLastIndex(b => b.start <= time);
  };
  const groups = new Map(), occupied = new Set(), timed = new Map();
  for (const line of previous.lyrics?.stale ? [] : previous.lyrics?.lines || []) {
    if (!validLyricSourceInterval(line, previous.duration)) continue;
    const time = line.start + (line.end-line.start)/2, i = owner(from, previous.duration, time);
    if (!groups.has(i)) groups.set(i, []);
    groups.get(i).push({ time, text:line.text.trim(), confidence:line.confidence });
  }
  from.forEach((bar,i) => {
    if (!bar.lyrics && bar.lyrics_source !== "manual") return;
    const lines = groups.get(i);
    // Only use timed lines that account for the actual saved text. An owner
    // override (including an explicitly cleared cue) must never be resurrected.
    if (bar.lyrics_source === "auto" && lines?.map(l=>l.text).join(" / ") === bar.lyrics) {
      for (const line of lines) {
        const dest = owner(to, result.duration, line.time);
        if (dest < 0 || occupied.has(dest)) fail();
        if (!timed.has(dest)) timed.set(dest, []);
        timed.get(dest).push(line);
      }
    } else {
      const dest = to.findIndex(b=>b.start === bar.start);
      if (dest < 0 || timed.has(dest) || occupied.has(dest)) fail();
      occupied.add(dest); copy(to[dest], bar);
    }
  });
  for (const [i,lines] of timed) {
    to[i].lyrics = lines.map(l=>l.text).join(" / ");
    to[i].lyrics_source = "auto";
    to[i].lyric_confidence = lines.at(-1).confidence;
  }
}

function applyLyricsReferenceToCurrentChart(lyricsResult) {
  if (!hasChart()) {
    return;
  }
  state.chart.lyrics = lyricsResult || { ok: false, lines: [] };
  state.chart.bars.forEach((bar) => {
    if (bar.lyrics_source !== "manual") {
      bar.lyrics = "";
      bar.lyrics_source = "";
      bar.lyric_confidence = null;
    }
  });

  const lines = Array.isArray(lyricsResult?.lines) ? lyricsResult.lines : [];
  const duration = Number.isFinite(state.chart.duration) ? state.chart.duration : Infinity;
  lines.forEach((line) => {
    if (!validLyricSourceInterval(line, duration)) return;
    const midpoint = line.start + (line.end-line.start)/2;
    // Playhead highlighting has a 30 ms snap tolerance. Lyric ownership is
    // exact on the source clock, like the backend's initial chart.
    if (midpoint >= duration) return;
    const index = state.chart.bars.findLastIndex(bar => Number.isFinite(bar.start) && bar.start <= midpoint);
    const bar = state.chart.bars[index];
    if (!bar || bar.lyrics_source === "manual") {
      return;
    }
    const text = String(line.text || "").replace(/\s+/g, " ").trim();
    if (!text) {
      return;
    }
    bar.lyrics = [bar.lyrics, text].filter(Boolean).join(" / ");
    bar.lyrics_source = "auto";
    bar.lyric_confidence = Number(line.confidence);
  });
}

async function reanalyzeSection(section) {
  if (state.isAnalyzing || state.drumBusy || state.melodyBusy || state.study?.busy) return;
  if (!state.audio?.path || state.audio.exists === false) {
    setStatus("Open or relink the source audio before reanalysis");
    return;
  }
  if (section === "all") {
    await analyzeAudio({ requireStems: true });
    return;
  }

  syncMetaToState();
  clearLog();
  const options = collectAnalysisOptions();
  const relevant = section === 'lyrics' ? ['lyrics_engine'] : ['chord_engine','notes_engine'];
  if (relevant.some(slot=>options[slot] && !['classic','whisper','faster-whisper'].includes(options[slot]))) {
    showErrorDialog('Optional local engines','Open the recording in a new session before running optional engines. Your current chart was retained.');
    return;
  }
  for (const slot of ['chord_engine','notes_engine','drum_engine','lyrics_engine','sheetsage_grid']) delete options[slot];
  const current = captureProjectScope();

  if (section === "lyrics") {
    options.lyrics_enabled = true;
    options.use_cache = false;
    const result = await runAnalysisWithOptions(options, "Reanalysing lyrics...", "Reanalysing lyrics", result => {
      if (!result?.lyrics?.ok) throw Error(`Lyrics unavailable: ${result?.lyrics?.error || "no transcription backend"}. Previous lyrics were retained.`);
    });
    if (!result || !current() || state.audio.exists === false) {
      return;
    }
    applyLyricsReferenceToCurrentChart(result.lyrics);
    renderBars();
    renderTimeline();
    renderChartPreview();
    updateRowState();
    setStatus(`Lyrics refreshed: ${result.lyrics.lines.length} lines`);
    return;
  }

  if (section === "chords") {
    options.lyrics_enabled = false;
    const previousChart = state.chart;
    // The title can safely be carried into any result. Other in-flight edits
    // may have a different measure grid, so never overwrite or guess ownership.
    const submittedContent = chartRefreshContent(previousChart);
    const result = await runAnalysisWithOptions(options, "Reanalysing chords...", "Reanalysing chords", candidate => {
      if (chartRefreshContent(previousChart) !== submittedContent) {
        throw Error("The chart changed during chord analysis. Your edits were retained; run again to refresh.");
      }
      copyExistingLyricsToBars(candidate, previousChart);
    });
    if (!result || !current() || state.audio.exists === false) {
      return;
    }
    result.title = previousChart?.title || result.title;
    result.lyrics = previousChart?.lyrics;
    StemManifest.markLyricSourceReview(result, state.audio, previousChart?.stems);
    preserveDrumAnalysis(result, previousChart, state.audio?.content_sha256);
    preserveMelodyAnalysis(result, previousChart, state.audio?.content_sha256);
    preserveModelTracks(result, previousChart, state.audio);
    if(typeof SongStructure!=='undefined'){SongStructure.bindSource(result,state.audio?.path);SongStructure.preserve(result,previousChart,true);}
    applyAnalyzedChart(result, { resetSelection: false });
    setStatus(`Chords refreshed: ${result.bars.length} bars`);
  }
}

// Bar editing changes measure ownership, not the recording's note times.
// Snapshot valid corrections before changing the bounds so a split/merge cannot
// duplicate detector evidence or silently discard a reviewed performance.
function captureMeasureEvidence(bar, end, retainFrom = -Infinity) {
  if (!bar || !Number.isFinite(Number(bar.start)) || !Number.isFinite(end) || end <= Number(bar.start)) {
    if (typeof setStatus === "function") setStatus("Select a measure with valid timing before editing.");
    return null;
  }
  const chart = state.chart, tracks = {};
  for (const kind of ["bass", "drums", "melody"]) {
    const entry = bar.transcription_review?.[kind];
    const edited = Array.isArray(entry?.events);
    if (edited && entry.basis !== transcriptionBasis(chart, bar, end, kind)) {
      if (typeof setStatus === "function") setStatus("Review or reset stale transcription edits before changing this bar.");
      return null;
    }
    const events = edited ? entry.events : typeof transcriptionRawEvents === "function"
      ? transcriptionRawEvents(chart, bar, end, kind) : [];
    tracks[kind] = { entry: edited ? cloneBar(entry) : null, events: cloneBar(events) };
  }
  // Repartition the original detector stream independently of manual chord
  // choices. Older saves can carry backups from a previous bar layout.
  const chordReview = bar.transcription_review?.chords;
  let detected = null;
  if (Array.isArray(chordReview?.detected)) {
    const bounds = chordReview.capture_bounds || [chordReview.detected[0]?.start, chordReview.detected.at(-1)?.end];
    if (bounds[0] !== bar.start || bounds[1] !== end) {
      setStatus("Original chord review belongs to different bar bounds. Reconcile it before restructuring.");
      return null;
    }
    const source = { chord_events: cloneBar(chordReview.detected) };
    const delta = (Number(chart.key_offset) || 0) - (Number(chordReview.capture_offset) || 0);
    if (delta) transposeBarChordFields(source, delta);
    detected = source.chord_events;
  }
  if (retainFrom > bar.start) {
    const before = event => (event.time ?? event.start) < retainFrom;
    // A correction can be intentional silence: check its source events too.
    const cutsReview = Object.entries(tracks).some(([kind, track]) => track.entry &&
      (track.events.some(before) || transcriptionRawEvents(chart, bar, end, kind).some(before)));
    if (cutsReview || detected?.some(before) || (bar.bass_events || []).some(before)) {
      setStatus("This change would discard pickup notes or reviewed events before the first bar. Keep a pickup bar.");
      return null;
    }
  }
  return { start: bar.start, end,
    bass: Array.isArray(bar.bass_events) ? cloneBar(bar.bass_events) : null, tracks,
    hasChords: Array.isArray(bar.chord_events),
    detected,
    chords: typeof barChordEvents === "function" ? barChordEvents(bar, end) : []
  };
}

function measureEventsInRange(events, start, end, kind) {
  if (kind === "drums") return events.filter(hit => hit && hit.time >= start && hit.time < end)
    .map(hit => ({ ...hit })).sort((a,b) => a.time-b.time);
  return events.flatMap(note => {
    if (!note || !Number.isFinite(note.start) || !Number.isFinite(note.end)) return [];
    const left = Math.max(start, note.start), right = Math.min(end, note.end);
    if (!(right > left)) return [];
    const piece = { ...note, start: left, end: right };
    if (left !== note.start || right !== note.end) {
      piece.attack_start = note.attack_start ?? note.start;
      if (kind === "melody") {
        piece.continuesFromPrevious = Boolean(note.continuesFromPrevious || left > note.start);
        piece.continuesToNext = Boolean(note.continuesToNext || right < note.end);
      }
    }
    return [piece];
  }).sort((a,b) => a.start-b.start);
}

function restoreMeasureEvidence(bar, end, snapshots) {
  const overlapping = snapshots.filter(snapshot => snapshot.start < end && snapshot.end > bar.start);
  if (overlapping.some(snapshot => snapshot.bass !== null)) {
    // Imported notes may extend past their owning measure. Preserve the
    // portion outside the changed region on its first/last new owner.
    const left=bar.start===Math.min(...snapshots.map(s=>s.start))?-Infinity:bar.start;
    const right=end===Math.max(...snapshots.map(s=>s.end))?Infinity:end;
    bar.bass_events = measureEventsInRange(snapshots.flatMap(snapshot => snapshot.bass || []), left, right, "bass");
  } else if (snapshots.some(snapshot => snapshot.bass !== null)) {
    delete bar.bass_events;
  }
  if (overlapping.some(snapshot => snapshot.detected)) {
    const originals = overlapping.flatMap(snapshot => snapshot.detected || snapshot.chords);
    const detected = measureChordEventsInRange(originals, bar.start, end);
    const review = bar.transcription_review ||= {};
    review.chords = { ...review.chords, detected, capture_bounds: [bar.start, end],
      capture_offset: Number(state.chart.key_offset) || 0,
      basis: transcriptionBasis(state.chart, bar, end, "chords"), verified: null };
  } else if (bar.transcription_review?.chords?.detected) {
    delete bar.transcription_review.chords;
  }
  for (const kind of ["bass", "drums", "melody"]) {
    const tracks = snapshots.map(snapshot => snapshot.tracks[kind]);
    const edited = overlapping.map(snapshot => snapshot.tracks[kind]).filter(track => track.entry);
    if (!edited.length) {
      if (Array.isArray(bar.transcription_review?.[kind]?.events)) delete bar.transcription_review[kind];
      continue;
    }
    const entry = { ...edited[0].entry,
      events: measureEventsInRange(tracks.flatMap(track => track.events), bar.start, end, kind),
      basis: transcriptionBasis(state.chart, bar, end, kind), verified: null };
    const references = [...new Set(edited.map(track => track.entry.reference).filter(Boolean))];
    if (references.length) entry.reference = references.join(" / ");
    (bar.transcription_review ||= {})[kind] = entry;
  }
}

// Moving a barline keeps the recorded chord intervals at their original
// source times. Clip only at the new ownership boundaries, flagging any
// clipped evidence rather than silently falling back to a bar-wide chord.
function restoreChordMeasureEvidence(bar, end, snapshots) {
  if (!snapshots.some(snapshot => snapshot.hasChords)) return;
  bar.chord_events = measureChordEventsInRange(snapshots.flatMap(snapshot => snapshot.chords), bar.start, end);
  syncBarChordSummary(bar);
}

function measureChordEventsInRange(events, start, end) {
  const pieces = events.flatMap(event => {
      const left = Math.max(start, event.start), right = Math.min(end, event.end);
      if (!(right > left)) return [];
      const copy = cloneBar(event);
      if (left !== copy.start || right !== copy.end) copy.evidence_stale = true;
      copy.start = left; copy.end = right;
      return [copy];
    }).sort((a,b) => a.start-b.start);
  const result = [];
  let cursor = start;
  for (const piece of pieces) {
    if (piece.end <= cursor) continue;
    if (piece.start > cursor) {
      // Millisecond endpoint rounding belongs to the previous event; a real
      // uncharted gap has no reliable chord and must be labeled N.C.
      if (result.length && piece.start - cursor <= .001) result.at(-1).end = piece.start;
      else result.push({ start: cursor, end: piece.start, chord: "N.C.", evidence_stale: true });
    }
    if (piece.start < cursor) { piece.start = cursor; piece.evidence_stale = true; }
    result.push(piece); cursor = piece.end;
  }
  if (cursor < end) {
    if (result.length && end - cursor <= .001) result.at(-1).end = end;
    else result.push({ start: cursor, end, chord: "N.C.", evidence_stale: true });
  }
  return result;
}

function preserveSplitRepeatBoundaries(left, right) {
  left.repeat_end = 0;
  right.repeat_start = false;
}

function addBar() {
  syncMetaToState();
  const selected = getSelectedBar();
  if (!selected && state.chart.bars.length) {
    if (typeof setStatus === "function") setStatus("Select a measure before adding a bar.");
    return;
  }
  const bar = selected ? cloneBar(selected) : {
    number: state.chart.bars.length + 1,
    section: "Unlabelled",
    chord: "C",
    repeat_start: false,
    repeat_end: 0,
    start: 0,
    lyrics: "",
    notes: ""
  };
  const end = selected ? barEndTime(state.selectedIndex) : 0;
  const evidence = selected ? captureMeasureEvidence(selected, end) : null;
  if (selected && !evidence) return;
  const middle = selected ? (Number(selected.start) + end) / 2 : 0;
  if (selected) {
    if (Array.isArray(selected.chord_events)) {
      selected.chord_events = splitEventsAtBoundary(selected.chord_events, middle)[0];
      bar.chord_events = retimeChordEvents(bar.chord_events, middle, end);
    }
    bar.start = middle;
    delete bar.bass_events;
    preserveSplitRepeatBoundaries(selected, bar);
  } else bar.start = 0;
  state.chart.bars.splice(state.selectedIndex + 1 || state.chart.bars.length, 0, bar);
  if (selected) {
    restoreMeasureEvidence(selected, middle, [evidence]);
    restoreMeasureEvidence(bar, end, [evidence]);
  }
  state.selectedIndex = Math.max(0, state.selectedIndex + 1);
  state.activeIndex = state.selectedIndex;
  state.selectedChordEventIndex = 0;
  if (Array.isArray(state.chart.bars[state.selectedIndex - 1]?.chord_events)) syncBarChordSummary(state.chart.bars[state.selectedIndex - 1]);
  if (Array.isArray(bar.chord_events)) syncBarChordSummary(bar);
  renumberBars();
  renderBars();
}

function duplicateBar() {
  const selected = getSelectedBar();
  if (!selected) {
    return;
  }
  const next = cloneBar(selected);
  const end = barEndTime(state.selectedIndex);
  const evidence = captureMeasureEvidence(selected, end);
  if (!evidence) return;
  const middle = (Number(selected.start) + end) / 2;
  if (Array.isArray(selected.chord_events)) {
    selected.chord_events = splitEventsAtBoundary(selected.chord_events, middle)[0];
    next.chord_events = retimeChordEvents(next.chord_events, middle, end);
  }
  next.start = middle;
  delete next.bass_events;
  preserveSplitRepeatBoundaries(selected, next);
  state.chart.bars.splice(state.selectedIndex + 1, 0, next);
  restoreMeasureEvidence(selected, middle, [evidence]);
  restoreMeasureEvidence(next, end, [evidence]);
  state.selectedIndex += 1;
  state.activeIndex = state.selectedIndex;
  state.selectedChordEventIndex = 0;
  if (Array.isArray(state.chart.bars[state.selectedIndex - 1]?.chord_events)) syncBarChordSummary(state.chart.bars[state.selectedIndex - 1]);
  if (Array.isArray(next.chord_events)) syncBarChordSummary(next);
  renumberBars();
  renderBars();
}

function splitBar() {
  const selected = getSelectedBar();
  if (!selected) {
    return;
  }
  const secondHalf = cloneBar(selected);
  const end = barEndTime(state.selectedIndex);
  const evidence = captureMeasureEvidence(selected, end);
  if (!evidence) return;
  const splitTime = (Number(selected.start) + end) / 2;
  if (Array.isArray(selected.chord_events)) {
    const [leftEvents, rightEvents] = splitEventsAtBoundary(selected.chord_events, splitTime);
    selected.chord_events = leftEvents;
    secondHalf.chord_events = rightEvents;
    secondHalf.lyrics = "";
    secondHalf.start = splitTime;
  } else {
    // Legacy bars still describe one valid chord; a slash is not a repeat
    // token in a chord symbol and must not turn a slash chord into invalid text.
    secondHalf.lyrics = "";
    secondHalf.start = splitTime;
  }
  delete secondHalf.bass_events;
  preserveSplitRepeatBoundaries(selected, secondHalf);
  state.chart.bars.splice(state.selectedIndex + 1, 0, secondHalf);
  restoreMeasureEvidence(selected, splitTime, [evidence]);
  restoreMeasureEvidence(secondHalf, end, [evidence]);
  if (Array.isArray(selected.chord_events)) {
    syncBarChordSummary(selected);
    syncBarChordSummary(secondHalf);
  }
  state.selectedChordEventIndex = Math.max(0, Math.min(Number(state.selectedChordEventIndex) || 0, Math.max(0, (selected.chord_events?.length || 1) - 1)));
  state.activeIndex = state.selectedIndex;
  renumberBars();
  renderBars();
}

function mergeBar() {
  if (!hasChart() || state.selectedIndex < 0 || state.selectedIndex >= state.chart.bars.length - 1) {
    return;
  }
  const current = state.chart.bars[state.selectedIndex];
  const next = state.chart.bars[state.selectedIndex + 1];
  const validRepeat = value => typeof repeatEndCount === "function" ? repeatEndCount(value) : (Number.isInteger(value) && value >= 1 ? value : 0);
  if (validRepeat(current.repeat_end) > 0 || next.repeat_start) {
    if (typeof setStatus === "function") setStatus("Clear the repeat at this barline before merging measures.");
    return;
  }
  const end = barEndTime(state.selectedIndex + 1);
  const evidence = [captureMeasureEvidence(current, next.start), captureMeasureEvidence(next, end)];
  if (evidence.some(snapshot => !snapshot)) return;
  current.chord_events = [...barChordEvents(current, Number(next.start)), ...barChordEvents(next, end)];
  current.lyrics = [current.lyrics, next.lyrics].filter(Boolean).join(" / ");
  current.notes = [current.notes, next.notes].filter(Boolean).join(" / ");
  current.repeat_start = Boolean(current.repeat_start);
  current.repeat_end = validRepeat(next.repeat_end) || 0;
  state.chart.bars.splice(state.selectedIndex + 1, 1);
  restoreMeasureEvidence(current, end, evidence);
  if (Array.isArray(current.chord_events)) syncBarChordSummary(current);
  state.selectedChordEventIndex = Math.max(0, Math.min(Number(state.selectedChordEventIndex) || 0, Math.max(0, (current.chord_events?.length || 1) - 1)));
  state.activeIndex = state.selectedIndex;
  renumberBars();
  renderBars();
}

function splitSelectedChordEvent() {
  const bar = getSelectedBar();
  if (!bar) return;
  const events = barChordEvents(bar, barEndTime(state.selectedIndex));
  const index = Math.max(0, Math.min(Number(state.selectedChordEventIndex) || 0, events.length - 1));
  const event = events[index];
  if (!event || Number(event.end) - Number(event.start) < .1) return;
  const next = splitChordEvent(events, index, (event.start + event.end) / 2);
  if (next.length === events.length) return;
  if (typeof captureDetectedChords === "function") captureDetectedChords(bar, barEndTime(state.selectedIndex), Number(state.chart.key_offset) || 0);
  bar.chord_events = next;
  state.selectedChordEventIndex = index;
  syncBarChordSummary(bar);
  renderBars();
}

function mergeSelectedChordEvents() {
  const bar = getSelectedBar();
  if (!bar) return;
  const events = barChordEvents(bar, barEndTime(state.selectedIndex));
  const index = Math.max(0, Number(state.selectedChordEventIndex) || 0);
  if (!Number.isInteger(index) || index >= events.length - 1) return;
  const next = mergeChordEvents(events, index);
  if (next.length === events.length) return;
  if (typeof captureDetectedChords === "function") captureDetectedChords(bar, barEndTime(state.selectedIndex), Number(state.chart.key_offset) || 0);
  bar.chord_events = next;
  state.selectedChordEventIndex = index;
  syncBarChordSummary(bar);
  renderBars();
}

function deleteBar() {
  if (!hasChart() || state.selectedIndex < 0) {
    return;
  }
  const deletedIndex = state.selectedIndex;
  const previous = state.chart.bars[deletedIndex - 1];
  const next = state.chart.bars[deletedIndex + 1];
  const removed = state.chart.bars[deletedIndex];
  const validRepeat = value => typeof repeatEndCount === "function" ? repeatEndCount(value) : (Number.isInteger(value) && value >= 1 ? value : 0);
  if (removed.repeat_start || validRepeat(removed.repeat_end) > 0 || validRepeat(previous?.repeat_end) > 0) {
    if (typeof setStatus === "function") setStatus("Clear the repeat marker before deleting this measure.");
    return;
  }
  const end = barEndTime(deletedIndex);
  const evidence = previous ? [captureMeasureEvidence(previous, removed.start), captureMeasureEvidence(removed, end)] : [];
  if (evidence.some(snapshot => !snapshot) || (!previous && !captureMeasureEvidence(removed, end, end))) return;
  state.chart.bars.splice(deletedIndex, 1);
  if (previous && Array.isArray(previous.chord_events) && previous.chord_events.length) {
    const nextBoundary = next ? Number(next.start) : Number(state.chart.duration);
    const last = previous.chord_events[previous.chord_events.length - 1];
    if (Number.isFinite(nextBoundary) && nextBoundary > last.start) {
      last.end = nextBoundary;
      last.evidence_stale = true;
      syncBarChordSummary(previous);
    }
  }
  if (previous) restoreMeasureEvidence(previous, end, evidence);
  state.selectedIndex = Math.min(state.selectedIndex, state.chart.bars.length - 1);
  state.activeIndex = state.selectedIndex;
  state.selectedChordEventIndex = 0;
  renumberBars();
  renderBars();
}

// The model splits each sustain at barlines. A later attack of the same
// pitch can separate its fragments in time order. Reassemble by source
// identity before the exporters resolve those overlapping notes.
function joinReviewedBassFragments(bars) {
  let previous = new Map();
  for (const bar of bars) {
    const current = new Map();
    bar.bass_events = bar.bass_events.filter(note => {
      if (!Number.isInteger(note.midi) || !Number.isFinite(note.attack_start) ||
          !Number.isFinite(note.start) || !Number.isFinite(note.end) || note.end <= note.start) return true;
      const key = note.midi + ':' + note.attack_start;
      const prior = previous.get(key);
      if (prior && prior.end === bar.start && note.start === bar.start &&
          !prior.reviewed_end && !note.reviewed_start) {
        prior.end = note.end;
        prior.reviewed_end = note.reviewed_end;
        current.set(key, prior);
        return false;
      }
      if (note.start === note.attack_start) current.set(key, note);
      return true;
    });
    previous = current;
  }
}

function midiExportData(chart, track = 'all') {
  // Large saved charts can contain model arrays and local paths. Send only
  // the chart clock and note tracks needed for this export.
  const events = (source, fields) => (Array.isArray(source) ? source : [])
    .filter(event => event && typeof event === 'object')
    .map(event => Object.fromEntries(fields.map(key => [key,event[key]])));
  const withAccompaniment = ['accompaniment','all-with-accompaniment','all-reviewed-with-accompaniment'].includes(track);
  if (track === 'all-with-accompaniment') track = 'all';
  if (track === 'all-reviewed-with-accompaniment') track = 'all-reviewed';
  const allEdits = track === 'all-reviewed';
  const bassEdits = allEdits || track === 'bass-reviewed';
  const drumEdits = allEdits || track === 'drums-reviewed';
  const melodyEdits = allEdits || track === 'melody-reviewed';
  const barEnd = index => chart.bars[index + 1]?.start ?? chart.duration;
  if ((drumEdits && chart.drums?.stale) || (!chart.drums?.ok && (track === 'drums-reviewed' ||
      (allEdits && chart.bars.some(bar => Array.isArray(bar.transcription_review?.drums?.events)))))) {
    throw Error('Reanalyse Drums before exporting with edits.');
  }
  if ((melodyEdits && chart.melody?.stale) || (!chart.melody?.ok && (track === 'melody-reviewed' ||
      (allEdits && chart.bars.some(bar => Array.isArray(bar.transcription_review?.melody?.events)))))) {
    throw Error('Reanalyse Vocal Melody before exporting with edits.');
  }
  for (const [kind, enabled] of [['bass', bassEdits], ['drums', drumEdits], ['melody', melodyEdits]]) {
    if (!enabled) continue;
    const stale = chart.bars.some((bar, index) => {
      const edit = bar.transcription_review?.[kind];
      return Array.isArray(edit?.events) && edit.basis !== transcriptionBasis(chart, bar, barEnd(index), kind);
    });
    if (stale) throw Error(`Review or reset stale ${kind === 'drums' ? 'drum' : kind} edits before exporting. The detected track is still available.`);
  }
  const drumEvents = drumEdits && chart.drums?.ok ? reviewedDrumTrack(chart) : chart.drums?.events;
  const melodyEvents = melodyEdits && chart.melody?.ok ? reviewedMelodyTrack(chart) : chart.melody?.events;
  const selection = allEdits ? 'all' : bassEdits ? 'bass' : drumEdits ? 'drums' : melodyEdits ? 'melody' : track;
  const wants = name => selection === 'all' || selection === name;
  const projectBass = bassEdits && chart.bars.some(owner=>Array.isArray(owner.transcription_review?.bass?.events));
  const bassOutside = (index, prefix) => {
    const boundary=prefix?chart.bars[0]?.start:chart.duration;
    if(!Number.isFinite(boundary)||index!==(prefix?0:chart.bars.length-1))return [];
    return chart.bars.flatMap(owner=>(owner.bass_events||[]).flatMap(note=>{
      if(!note||!Number.isFinite(note.start)||!Number.isFinite(note.end))return [];
      const start=prefix?note.start:Math.max(note.start,boundary),end=prefix?Math.min(note.end,boundary):note.end;
      return end-start>.001?[{...note,start,end,attack_start:Number.isFinite(note.attack_start)?note.attack_start:note.start}]:[];
    }));
  };
  const suffix = [allEdits ? 'with edits' : bassEdits ? 'bass edits' : drumEdits ? 'drum edits' : melodyEdits ? 'melody edits' : '',
    withAccompaniment ? 'generated accompaniment' : ''].filter(Boolean).join(' + ');
  const concertOffset = Number.isInteger(chart.key_offset) ? chart.key_offset : 0;
  const projection = {
    title: suffix ? `${chart.title || 'Chord chart'} - ${suffix}` : chart.title, tempo: chart.tempo, time_signature: chart.time_signature,
    midi_track: selection, beat_times: chart.beat_times || [],
    ...(withAccompaniment ? {accompaniment_events: chart.bars.flatMap((bar,index) =>
      // Missing or empty means the displayed legacy summary. A populated list
      // is authoritative for playback: do not fill silent spans between events.
      // Concert-pitch MIDI tracks require transposing written chord labels back
      // by -key_offset so accompaniment stays in key with bass and melody.
      events(Array.isArray(bar.chord_events) && bar.chord_events.length ? bar.chord_events : barChordEvents(bar,barEnd(index)),
        ['start','end','chord']).map(event => concertOffset && typeof transposeChordText === 'function'
          ? { ...event, chord: transposeChordText(event.chord, -concertOffset) } : event))} : {}),
    bars: chart.bars.map((bar, index) => {
      const end = barEnd(index);
      const bassReviewed = bassEdits && Array.isArray(bar.transcription_review?.bass?.events);
      const bass = projectBass ? [...bassOutside(index,true),...effectiveTranscriptionEvents(chart,bar,end,'bass',index),...bassOutside(index,false)]
        : bar.bass_events;
      const fields = ['start','end','midi','attack_start'];
      if (bassReviewed) fields.push('reviewed_start','reviewed_end');
      return {
        start: bar.start, time_signature: bar.time_signature,
        bass_events: wants('bass') ? events(bass,fields) : []
      };
    }),
    drums: {ok: wants('drums') && chart.drums?.ok === true, events: wants('drums') ? events(drumEvents,['time','instrument']) : []},
    melody: {ok: wants('melody') && chart.melody?.ok === true, events: wants('melody') ? events(melodyEvents,['start','end','midi']) : []}
  };
  if (bassEdits && chart.bass_transcription?.engine === 'dettato') joinReviewedBassFragments(projection.bars);
  return projection;
}

// Explicit reviewed score exports use the same source-clock projection and
// stale-edit guards as reviewed MIDI, without changing the decoded chart or
// the existing detected/chord-only MusicXML modes.
function reviewedMusicxmlChart(chart, mode) {
  const full = mode === "full-score";
  const tracks = midiExportData(chart, full ? "all-reviewed" : "melody-reviewed");
  return {
    ...chart,
    melody: { ...chart.melody, ...tracks.melody },
    ...(full ? {
      bars: chart.bars.map((bar,index) => ({ ...bar, bass_events: tracks.bars[index].bass_events })),
      drums: { ...chart.drums, ...tracks.drums }
    } : {})
  };
}

function captureProjectExportPaths() {
  if (typeof state === 'undefined') return [];
  const rows = [state.chart?.stems?.stems, state.chart?.stems?.extra_stems,
    state.audioPreview?.stems?.stems, state.audioPreview?.stems?.extra_stems]
    .flatMap(value => Array.isArray(value) ? value : []);
  return [state.sessionPath, state.audio?.path, state.audio?.coverPath, state.chart?.source_path,
    state.chart?.lyrics?.source_path, state.audioPreview?.path, ...rows.map(row => row?.path)]
    .filter(value => typeof value === 'string' && value);
}

let pdfExportSequence = 0;
async function exportChart(format) {
  if (!hasChart()) {
    return;
  }
  syncMetaToState();
  const sameProject = captureProjectScope();
  const protectedPaths = window.chordPilot.isWebRuntime ? [] : captureProjectExportPaths();
  const printSequence = format === 'pdf' ? ++pdfExportSequence : null;
  const printRenderer = state.chartRenderer;
  const printRequest = printSequence === null ? undefined
    : (window.crypto?.randomUUID?.() || `${Date.now()}-${printSequence}`);
  const current = () => sameProject() && (printSequence === null ||
    (printSequence === pdfExportSequence && state.chartRenderer === printRenderer
      && (state.currentView === undefined || state.currentView === 'song')
      && (state.editorPanel === undefined || state.editorPanel === 'table')));
  if (printRequest) window.chordPilotPrintScope = token => token === printRequest && current();
  const finishLoading = beginLoading(`Exporting ${format.toUpperCase()}...`);
  setStatus(`Exporting ${format.toUpperCase()}...`);
  try {
    if (format === 'pdf') {
      await prepareChartPrint(current);
      if (!current()) return;
      if (window.chordPilot.isWebRuntime) { window.print(); setStatus('Print dialog closed'); return; }
    }
    const track = format === 'midi' ? document.getElementById('midiExportTrack')?.value : undefined;
    const editedCombined = ['all-edited-with-contour-and-drum-velocity', 'all-edited-with-contour-and-drum-velocity-piano'].includes(track);
    const editedBendMode = editedCombined || track === 'all-edited-with-contour' ? 'all-reviewed'
      : track === 'melody-edited-with-contour' ? 'melody-reviewed' : null;
    const combinedMode = ['all-edited-with-contour-and-drum-velocity-piano','all-with-contour-and-drum-velocity-piano'].includes(track) ? 'with-accompaniment'
      : editedCombined || track === 'all-with-contour-and-drum-velocity' ? 'tracks' : undefined;
    const reviewedBendTrack = ['melody-with-contour','melody-edited-with-contour'].includes(track) ? 'melody'
      : ['all-with-contour','all-edited-with-contour'].includes(track) ? 'all' : null;
    const editedProjection = editedBendMode ? midiExportData(state.chart, editedBendMode) : undefined;
    if (editedProjection) {
      if (!state.chart.melody?.ok || !['vocals', 'vocals_lead'].includes(state.chart.melody?.source) || !state.chart.melody?.fingerprint || state.chart.melody?.stale) {
        throw Error('Reanalyse Vocal Melody before matching a reviewed contour to edits.');
      }
      editedProjection.melody.fingerprint = state.chart.melody.fingerprint;
      editedProjection.melody.source = state.chart.melody.source;
      if (editedCombined) {
        if (!state.chart.drums?.ok || !state.chart.drums.fingerprint || state.chart.drums.stale)
          throw Error('Reanalyse Drums before matching reviewed velocities to edits.');
        editedProjection.drums.fingerprint = state.chart.drums.fingerprint;
      }
    }
    const selection = format === "musicxml" ? document.getElementById("musicxmlExportMode")?.value : undefined;
    const reviewedScore = ["lead-sheet-reviewed", "full-score-reviewed"].includes(selection);
    const scoreMode = reviewedScore ? selection.replace("-reviewed", "") : selection;
    const score = reviewedScore ? reviewedMusicxmlChart(state.chart, scoreMode) : state.chart;
    const scoreArgs = scoreMode && scoreMode !== "chords" ? [scoreMode] : [];
    const result = combinedMode
      ? await window.chordPilot.exportReviewedMelodyMidi('all', editedProjection || null, combinedMode, protectedPaths)
      : reviewedBendTrack
      ? await window.chordPilot.exportReviewedMelodyMidi(reviewedBendTrack, editedProjection, undefined, protectedPaths)
      : await window.chordPilot.exportChart(format === 'midi' ? midiExportData(state.chart, track) : score, format,
          ...(window.chordPilot.isWebRuntime ? [current] : [printRequest, protectedPaths]), ...scoreArgs);
    if (!current()) return;
    setStatus(result ? (combinedMode
      ? `Exported MIDI with ${result.reviewed_attacks} reviewed drum attacks.` + (editedCombined
        ? ` Drum attacks skipped: ${result.skipped_reviewed_attacks}. Contours matched: ${result.matched_contours}, skipped: ${result.unmatched_contours}.`
        : ' Included the saved vocal contour.')
      : editedProjection
      ? `Exported MIDI. Contours matched: ${result.matched_contours}; skipped on changed notes: ${result.unmatched_contours}.`
      : `Exported ${format.toUpperCase()}`) : "Export cancelled");
  } catch (error) {
    if (!current()) return;
    setStatus(error.message);
    showErrorDialog("Export Error", error.message);
  } finally {
    if (printSequence !== null && printSequence === pdfExportSequence) {
      delete window.chordPilotPrintScope;
      if (typeof setTablePrintValues === 'function') setTablePrintValues(false);
      if (typeof setCompactChartPrinting==='function') setCompactChartPrinting(false);
    }
    finishLoading();
  }
}

let audioExportFormatPending = false;
function chooseWebAudioExportFormat(label) {
  const dialog = document.getElementById("webAudioExportDialog");
  const format = document.getElementById("webAudioExportFormat");
  if (!dialog || !format || dialog.open || audioExportFormatPending) return Promise.resolve(null);
  document.getElementById("webAudioExportName").textContent = label || "Audio track";
  format.value = "wav";
  dialog.returnValue = "cancel";
  audioExportFormatPending = true;
  return new Promise(resolve => {
    const finish = () => {
      audioExportFormatPending = false;
      resolve(dialog.returnValue === "export" ? format.value : null);
    };
    dialog.addEventListener("close", finish, { once: true });
    try { dialog.showModal(); }
    catch (_) {
      dialog.removeEventListener("close", finish);
      audioExportFormatPending = false;
      resolve(null);
    }
  });
}

async function exportAudioTrack(source) {
  if (!source?.path) {
    setStatus("No audio track available to export");
    return;
  }

  const sameProject = captureProjectScope();
  const path=source.sourcePath || source.path;
  const identity=row=>typeof StemManifest!=='undefined'?StemManifest.takeIdentity(row):JSON.stringify([row?.path,row?.content_sha256]);
  const stem=typeof state==='undefined'?null:state.stemPlayers?.find(player=>player.stem?.path===path)?.stem;
  const preview=typeof state!=='undefined'&&state.audioPreview?.path===path?state.audioPreview:null;
  const original=typeof state!=='undefined'&&state.audio?.path===path?state.audio:null;
  const take=identity(stem||preview||original);
  const current=()=>sameProject()&&(!stem||identity(state.stemPlayers?.find(player=>player.stem?.name===stem.name)?.stem)===take)&&
    (!preview||identity(state.audioPreview)===take)&&(!original||identity(state.audio)===take);
  const shownHash=(stem||preview)?.content_sha256;
  if(source.expectedTrackHash&&shownHash&&source.expectedTrackHash.toLowerCase()!==shownHash.toLowerCase()){
    setStatus("The selected audio take changed. Export from the current lane.");return;
  }
  if (typeof state !== "undefined" && (source.sourcePath || source.path) === state.audio?.path) {
    const expectedSourceHash = savedAudioFingerprint(state.audio, state.chart);
    if(source.expectedSourceHash&&expectedSourceHash&&source.expectedSourceHash.toLowerCase()!==expectedSourceHash.toLowerCase()){
      setStatus("The selected audio take changed. Export from the current lane.");return;
    }
    if (expectedSourceHash) source = {...source, expectedSourceHash};
  }
  const protectedPaths = window.chordPilot.isWebRuntime ? [] : captureProjectExportPaths();
  if (protectedPaths.length) source = { ...source, protectedPaths };
  if (window.chordPilot.isWebRuntime) {
    const format = await chooseWebAudioExportFormat(source.label);
    if (!current()) return;
    if (!format) { setStatus("Audio export cancelled"); return; }
    source = { ...source, format };
  }
  const finishLoading = beginLoading(`Exporting ${source.label || "audio"}...`);
  setStatus(`Exporting ${source.label || "audio"}...`);
  try {
    const result = await window.chordPilot.exportAudioTrack(source, ...(window.chordPilot.isWebRuntime ? [current] : []));
    if (!current()) return;
    setStatus(result ? `Exported ${source.label || "audio"} as ${String(result.format || "audio").toUpperCase()}` : "Audio export cancelled");
  } catch (error) {
    if (!current()) return;
    if (isOriginalSourceUnverified(error)) markOriginalSourceUnverified();
    setStatus(error.message);
    showErrorDialog("Audio Export Error", error.message);
  } finally {
    finishLoading();
  }
}

function buildSessionPayload() {
  syncMetaToState();
  if(typeof SongStructure!=='undefined')SongStructure.bindSource(state.chart,state.audio?.path);
  return {
    app: "ChordPilot",
    version: 1,
    saved_at: new Date().toISOString(),
    audio: state.audio,
    chart: state.chart,
    studies: studyCopy(state.studies || []),
    analysis: {
      mode: elements.analysisModeInput.value,
      options: collectAnalysisOptions()
    },
    ui: {
      selectedIndex: state.selectedIndex,
      selectedChordEventIndex: state.selectedChordEventIndex,
      activeIndex: state.activeIndex,
      editorPanel: state.editorPanel,
      masterVolume: state.masterVolume,
      ...(typeof stemMixerSettings === "function" ? { stemMixer: stemMixerSettings(state.chart?.stems) } : {}),
      playbackRate: state.playbackRate,
      metronomeEnabled: state.metronomeEnabled,
      metronomeRate: state.metronomeRate,
      metronomeVolume: state.metronomeVolume,
      tuningReferenceHz: state.tuningReferenceHz,
      timelineZoom: state.timelineZoom,
      waveformView: state.waveformView,
      followTimeCursor: state.followTimeCursor !== false,
      barsPerLine: chartBarsPerLine(),
      chartRenderer: state.chartRenderer,
      spreadsheetChart: spreadsheetChartSettings(state.spreadsheetChart),
      chartAutoFollow: Boolean(state.chartAutoFollow),
      detailPaneWidth: state.detailPaneWidth,
      notationUseKeySignature: state.notationUseKeySignature !== false,
      bassStrings: typeof BassTuning==='undefined' ? (state.bassStrings === 5 ? 5 : 4) : BassTuning.normalizeStringCount(state.bassStrings),
      bassNotationMode: ['tab','notation'].includes(state.bassNotationMode) ? state.bassNotationMode : 'both',
      melodyNotation: melodyNotationSettings(state.melodyNotation),
      detailSectionLayout: state.detailSectionLayout,
      currentTime: state.unlinkedSourceTime ?? (elements.audioPlayer.currentTime || 0) * (Number(state.audioPreview?.tempoRate) || 1)
    }
  };
}

const pendingSessionSaves = new Set();
async function saveSession(options = {}) {
  if ([...pendingSessionSaves].some(current => current())) {
    setStatus("A save is already in progress for this session.");return;
  }
  if (typeof saveCurrentStudy === "function" && (state.study?.pendingRuns?.length || (state.study?.openStudyId && state.study?.dirty)) && !saveCurrentStudy({ silent: true })) {
    setStudyMessage("Complete the current study's range and sources before saving this session."); return;
  }
  const studySaveSnapshot = typeof studySaveToken === "function" ? studySaveToken() : "";
  const session = buildSessionPayload();
  if (!session.audio && !session.chart) {
    setStatus("Nothing to save");
    return;
  }

  const finishLoading = beginLoading("Saving session...");
  const current = captureProjectScope();
  pendingSessionSaves.add(current);
  try {
    const result = await window.chordPilot.saveSession(session, { path: state.sessionPath, saveAs: Boolean(options.saveAs) });
    const sameProject = current();
    if (result?.path) {
      if (sameProject) {
        state.sessionPath = result.path;
        if (typeof studySaveToken === "function" && studySaveToken() === studySaveSnapshot) {
          state.study.dirty = false;
          renderStudy();
        }
      }
      rememberSession(result.path, session);
      addJob(`Session saved: ${session.chart?.title || session.audio?.name || "Untitled"}${result.downloadError?" (download failed; retry from Open Session)":""}`, "done");
    }
    if (sameProject) setStatus(result?.downloadError ? "Session saved on server. Download failed; use Download in Open Session to retry." : result ? "Session saved" : "Save cancelled");
  } catch (error) {
    if (!current()) { addJob("Could not save previous session", "error"); return; }
    setStatus(error.message);
    showErrorDialog("Save Session Error", error.message);
  } finally {
    pendingSessionSaves.delete(current);
    finishLoading();
  }
}

function restoreSessionPayload(session) {
  stopMasterTransport();
  if(typeof abandonRendererAnalysis==="function")abandonRendererAnalysis();
  invalidateAudioPreviewRequest();
  if(typeof stopTranscriptionListen==='function') stopTranscriptionListen();
  if (typeof resetStudyState === "function") resetStudyState();
  state.studies = normalizeStudies(session.studies);
  state.audio = session.audio || null;
  state.chart = session.chart || null;
  if(typeof SongStructure!=='undefined'){SongStructure.ensure(state.chart);SongStructure.bindSource(state.chart,state.audio?.path);}
  state.audioPreview = null;
  state.audioPreviewBusy = false;
  ensureChartKeyState(state.chart);
  ensureChartTempoState(state.chart);
  const lastBar = Array.isArray(state.chart?.bars) ? state.chart.bars.length - 1 : -1;
  const savedBarIndex = (index, fallback) => Math.max(-1, Math.min(lastBar, Number.isInteger(index) ? index : fallback));
  state.selectedIndex = savedBarIndex(session.ui?.selectedIndex, 0);
  state.activeIndex = savedBarIndex(session.ui?.activeIndex, state.selectedIndex);
  const selectedEvents = typeof chordEventsForBar === "function" ? chordEventsForBar(state.selectedIndex)
    : (state.chart?.bars?.[state.selectedIndex]?.chord_events || []);
  const event = session.ui?.selectedChordEventIndex;
  state.selectedChordEventIndex = Number.isInteger(event) && event >= 0 && event < selectedEvents.length ? event : 0;
  state.activeChordEventIndex = 0;
  state.activeBeatNumber = null;
  state.activeDetailSpectrumStart = null;
  state.masterVolume = Number.isFinite(Number(session.ui?.masterVolume)) ? Number(session.ui.masterVolume) : state.masterVolume;
  state.playbackRate = Number.isFinite(Number(session.ui?.playbackRate)) ? Number(session.ui.playbackRate) : 1;
  state.metronomeEnabled = Boolean(session.ui?.metronomeEnabled);
  state.metronomeRate = session.ui?.metronomeRate === "bar" ? "bar" : "beat";
  state.metronomeVolume = Number.isFinite(Number(session.ui?.metronomeVolume)) ? Number(session.ui.metronomeVolume) : state.metronomeVolume;
  state.tuningReferenceHz = Number.isFinite(Number(session.ui?.tuningReferenceHz)) ? Number(session.ui.tuningReferenceHz) : 440;
  state.timelineZoom = Number(session.ui?.timelineZoom) || 1;
  if (typeof normalizeWaveformView === 'function') state.waveformView = normalizeWaveformView(session.ui?.waveformView);
  state.followTimeCursor = session.ui?.followTimeCursor !== false;
  state.barsPerLine = Number(session.ui?.barsPerLine) === 2 ? 2 : 4;
  if(['bandstand','ireal','table','spreadsheet','grid','bass','drums','melody','numbered','chordpro'].includes(session.ui?.chartRenderer)) {
    state.chartRenderer = session.ui.chartRenderer === 'ireal' ? 'bandstand' : session.ui.chartRenderer;
    if(elements.chartRendererInput)elements.chartRendererInput.value=state.chartRenderer;
  }
  state.chartAutoFollow = Boolean(session.ui?.chartAutoFollow);
  if (elements.barsPerLineInput) elements.barsPerLineInput.value = String(state.barsPerLine);
  if (elements.chartAutoFollowInput) elements.chartAutoFollowInput.checked = state.chartAutoFollow;
  state.detailPaneWidth = Number(session.ui?.detailPaneWidth) || state.detailPaneWidth;
  state.notationUseKeySignature = session.ui?.notationUseKeySignature !== false;
  state.bassStrings = typeof BassTuning==='undefined' ? (session.ui?.bassStrings === 5 ? 5 : 4) : BassTuning.normalizeStringCount(session.ui?.bassStrings);
  state.bassNotationMode = ['tab','notation'].includes(session.ui?.bassNotationMode) ? session.ui.bassNotationMode : 'both';
  state.melodyNotation=melodyNotationSettings(session.ui?.melodyNotation);
  state.spreadsheetChart=spreadsheetChartSettings(session.ui?.spreadsheetChart);
  if (typeof normalizeDetailSectionLayout === 'function') {
    state.detailSectionLayout = normalizeDetailSectionLayout(session.ui?.detailSectionLayout);
    applyDetailSectionLayout();
  }
  elements.analysisModeInput.value = session.analysis?.mode || state.chart?.analysis_engine?.mode || "fast";
  applyAnalysisOptions(session.analysis?.options || state.chart?.analysis_engine?.options || {}, { legacyDefaults: true });

  clearStems();
  if (typeof restoreStemMixer === "function") restoreStemMixer(session.ui?.stemMixer, state.chart?.stems);
  const savedTime = Number(session.ui?.currentTime);
  const currentTime = Number.isFinite(savedTime) && savedTime > 0 ? savedTime : 0;
  const sourceReady = state.audio?.url && state.audio.exists !== false;
  // No media clock is available until the user links the missing source.
  state.unlinkedSourceTime = sourceReady ? null : currentTime;
  if (sourceReady) {
    loadMasterAudio(state.audio.url, currentTime);
    elements.analyzeBtn.disabled = Boolean(state.isAnalyzing);
    updateProjectIdentity();
  } else {
    elements.audioPlayer.removeAttribute("src");
    elements.audioPlayer.load?.();
    elements.analyzeBtn.disabled = true;
    updateProjectIdentity("Session has no audio file.");
  }

  renderMeta();
  renderSourceInfo();
  renderBars();
  renderStems(state.chart?.stems);
  applyMasterVolume();
  applyPlaybackRate();
  applyMetronomeSettings();
  applyDetailPaneWidth();
  applyTimelineZoom({ render: true });

  updateRowState({ scroll: true });
  updatePlayhead();
  // Opening a song starts at Timeline, regardless of its last saved workspace.
  openEditorPanel("analysis");
  renderHome();
}

function openSession() {
  return loadSelectedSession();
}

function openSessionPath(sessionPath) {
  return loadSelectedSession(sessionPath);
}

async function loadSelectedSession(sessionPath) {
  const recent = sessionPath !== undefined;
  const current = captureProjectOpenScope();
  const finishLoading = beginLoading(recent ? "Opening recent session..." : "Opening session...");
  let applying = false;
  try {
    const result = await (recent ? window.chordPilot.openSessionPath(sessionPath) : window.chordPilot.openSession());
    if (!current()) return;
    if (!result?.session) {
      if (!recent) setStatus("Open cancelled");
      return;
    }
    // Restoration changes the very identities used to reject a stale response.
    applying = true;
    restoreSessionPayload(result.session);
    state.sessionPath = result.path;
    rememberSession(result.path, result.session);
    addJob(`Session opened: ${result.session.chart?.title || result.session.audio?.name || "Untitled"}`, "done");
    const missing = result.session.audio?.sourceMismatch ? " - recording differs from saved source; relink the original"
      : result.session.audio?.exists === false ? " - audio file missing" : "";
    setStatus(`Session loaded${missing}`);
  } catch (error) {
    if (!applying && !current()) return;
    if (recent) addJob("Could not open recent session", "error");
    setStatus(error.message);
    showErrorDialog("Open Session Error", error.message);
  } finally {
    finishLoading();
  }
}
