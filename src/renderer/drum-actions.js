function hasDrumStem(chart = state.chart) {
  return Boolean(chart?.stems?.ok && chart.stems.stems?.some(stem => stem.name === 'drums' && (stem.path || stem.id || stem.url) && stem.exists !== false && stem.status !== 'missing'));
}

async function runDrumJob(prepare = false, force = false) {
  if (state.drumBusy || state.melodyBusy || state.isAnalyzing || state.study?.busy || !state.audio?.path || state.audio.exists===false || !hasChart()) return;
  const chart = state.chart, audio = state.audio, audioPath = audio.path, bundle = chart.stems;
  const take = StemManifest.drumLane(bundle), identity = StemManifest.takeIdentity(take);
  const current = () => state.chart === chart && state.audio === audio && audio.exists !== false && (prepare ? chart.stems === bundle
    : StemManifest.takeIdentity(StemManifest.drumLane(chart.stems)) === identity);
  const owner=typeof beginRendererAnalysisJob==="function"?beginRendererAnalysisJob():null;
  const owned=()=>!owner||rendererAnalysisCurrent(owner);
  const label = prepare ? 'Preparing stems' : 'Analysing drums';
  state.drumBusy = true; state.drumError = null;
  setAnalysisActive(true, `${label}…`);updateButtons();
  renderBars();const job=addJob(label, 'running');appendLog(`drums: ${label.toLowerCase()}`);
  try {
    if (prepare) {
      const opts = typeof collectAnalysisOptions === 'function' ? collectAnalysisOptions() : undefined;
      const stems = await window.chordPilot.prepareStems(audioPath, opts, savedAudioFingerprint(audio, chart),...(owner?.args||[]));
      if (!stems?.ok) throw new Error(stems?.error || 'Stem preparation failed.');
      if (!owned() || !current()) { finishJob(job, `${label} finished for the previous session`); return; }
      if(typeof invalidatePreviewForStemReplacement==="function")invalidatePreviewForStemReplacement(bundle,stems);
      chart.stems = stems;
      StemManifest.updatePreparedTrackReviews(chart,bundle,stems,audio);
      renderStems(stems);
      const names = [...stems.stems, ...(stems.extra_stems || [])].map(stem => stem.name);
      setStatus(`Stems ready · ${names.join(', ')}`);
    } else {
      const request = {audioPath,force};
      const expectedSourceHash = savedAudioFingerprint(audio, chart);
      if (expectedSourceHash) request.expectedSourceHash = expectedSourceHash;
      const key = window.chordPilot.isWebRuntime ? "id" : "path";
      request[key === "id" ? "expectedStemIds" : "expectedStemPaths"] = {drums:take?.[key] ?? null};
      if (take?.content_sha256) request.requestedTakeHashes = {drums:take.content_sha256};
      const result = await window.chordPilot.analyzeDrums(request,...(owner?.args||[]));
      if (!result?.ok || !Array.isArray(result.events)) throw new Error(result?.error || 'Drum analysis returned no result.');
      if (!owned() || !current()) { finishJob(job, `${label} finished for the previous session`); return; }
      if (chart.drums?.previous_reviews) result.previous_reviews = chart.drums.previous_reviews;
      chart.drums = result;
      setStatus(`Drum sheet ready: ${result.events.length} estimated hits${result.cached ? ' · cached' : ''}`);
    }
    finishJob(job, `${label} complete`);
  } catch (error) {
    if(!owned()){finishJob(job,`${label} cancelled after changing project`);return;}
    appendLog(`drums: ${error.message}`);finishJob(job, `${label} failed: ${error.message}`, 'error');
    if (current()) {
      if (isOriginalSourceUnverified(error)) markOriginalSourceUnverified();
      state.drumError = {chart,message:error.message};
      setStatus(error.message);showErrorDialog(prepare ? 'Stem Separation' : 'Drum Analysis',error.message);
    }
  } finally {
    if(!owner||endRendererAnalysisJob(owner)){state.drumBusy = false;setAnalysisActive(false);updateButtons();renderBars();renderHome();}
  }
}

async function analyzeDrums(force = false) { return runDrumJob(false,force); }
async function prepareDrumStems() { return runDrumJob(true); }
