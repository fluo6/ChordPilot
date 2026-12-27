const defaultStemVolume = 0.8;
let stemPlaybackRequest = 0;
let stemSeekTimer = null;

function stopStemSeekCheck() {
  clearInterval(stemSeekTimer);
  stemSeekTimer = null;
}

function settleStemSeek({ afterStart = false } = {}) {
  stopStemSeekCheck();
  const master = elements.audioPlayer;
  if (!state.stemPlayers.length || isSourcePlaybackMode()) return;
  // A native scrub has no timeline click to clear any drift correction.
  if (!afterStart) syncStemTimes({ isSeek: true });
  if (master.paused || master.seeking || master.readyState < 3) return;
  // On Windows a decoder can report "seeked" and then hold its clock
  // for several hundred ms. Check actual progress until playback settles.
  const until = Date.now() + 1600;
  stemSeekTimer = setInterval(() => {
    if (master.paused || master.seeking || master.readyState < 3 || isSourcePlaybackMode() || Date.now() >= until) {
      stopStemSeekCheck();
      return;
    }
    for (const { audio } of state.stemPlayers) {
      if (audio.paused || audio.muted || audio.seeking || audio.error) continue;
      if (Math.abs(audio.currentTime - master.currentTime) > 0.095) {
        audio.currentTime = master.currentTime;
      }
    }
  }, 40);
}

const stemRoleLabels = new Map([
  ["lead_vocal", "Lead vocal"], ["backing_vocal", "Backing vocals"], ["backing_choir", "Choir"],
  ["winds", "Winds"], ["brass", "Brass"], ["strings", "Strings"],
  ["acoustic_guitar", "Acoustic guitar"], ["electric_guitar", "Electric guitar"]
]);
function stemLaneLabel(name, hasIsolatedAccompaniment = false, role, model) {
  if (name === "other_residual") return "Remaining accompaniment";
  if (name === "other" && hasIsolatedAccompaniment) return "Other (combined)";
  const label = stemRoleLabels.get(role) || name;
  return model === "Karaoke 2 estimate" && (role === "lead_vocal" || role === "backing_vocal") ? label + " estimate" : label;
}

function clearStems({ preserveMasterMute = false } = {}) {
  stopStemSeekCheck();
  stemPlaybackRequest += 1;
  state.stemPlayers.forEach((item) => {
    item.audio.pause();
    item.audio.src = "";
  });
  state.stemPlayers = [];
  state.soloStem = null;
  state.useStemMixPlayback = false;
  state.stemMixMemory = null;
  if (!preserveMasterMute) {
    elements.audioPlayer.muted = false;
    state.previewStemWarning = null;
  }
  renderTableStemMixer();
}

function enableStemMixPlayback() {
  state.useStemMixPlayback = true;
}

function stemMixSnapshot() {
  const memory = state.stemMixMemory;
  const live = state.stemPlayers.length > 0;
  const players = new Map(memory?.players || []);
  const laneModes = new Map(memory?.laneModes || []);
  const laneParents = new Map(memory?.laneParents || []);
  for (const player of state.stemPlayers) {
    players.set(player.stem.name, { muted: player.muted, volume: player.volume });
    laneModes.set(player.stem.name, player.lane?.mode || (player.isExtra ? "solo" : "base"));
    if (player.lane?.mode === "component" && player.lane.parent) laneParents.set(player.stem.name, player.lane.parent);
  }
  // A transformed set can omit an optional audition lane. Remember the choice
  // for the original while playing only the media available in this preview.
  const unavailableSolo = memory?.previewOmittedSolo && memory?.soloStem
    && !state.stemPlayers.some(p => p.stem.name === memory.soloStem) ? memory.soloStem : null;
  return {
    soloStem: (live ? state.soloStem || unavailableSolo : memory?.soloStem) || null,
    active: Boolean(live ? state.useStemMixPlayback : memory?.active),
    players, laneModes, laneParents
  };
}

function stemLaneModes(stemsResult) {
  return new Map((StemManifest.withStemManifest(stemsResult)?.manifest?.lanes || []).map(lane => [lane.id, lane.mode]));
}
function stemLaneParents(stemsResult) {
  return new Map((StemManifest.withStemManifest(stemsResult)?.manifest?.lanes || [])
    .filter(lane => lane.mode === "component" && lane.parent).map(lane => [lane.id, lane.parent]));
}

// A lane can be absent from a newly prepared manifest. A syntactically
// valid saved active solo is still an explicit restriction, not permission
// to substitute other audio. The timeline exposes its Clear solo control.
function validSoloId(value) {
  return typeof value === "string" && /^[a-z0-9_-]{1,64}$/i.test(value);
}

function stemMixerSettings(stemsResult) {
  const current = stemMixSnapshot();
  const lanes = [];
  const allowed = stemLaneModes(stemsResult);
  for (const [id, pref] of current.players) {
    if (!Number.isFinite(pref.volume)) continue;
    const known = allowed.has(id), mode = allowed.get(id) || current.laneModes.get(id);
    // Only an explicit missing-lane restriction needs to survive an omitted
    // bundle. Keep its previous mode without inventing a playback lane.
    if (!known && (!current.active || !validSoloId(id) || !restrictedStemSetting(mode, pref))) continue;
    const parent = mode === "component" ? current.laneParents.get(id) : null;
    lanes.push({ id, ...(!known ? { mode, ...(validSoloId(parent) ? { parent } : {}) } : {}), ...(mode === "solo" ? {} : { muted: Boolean(pref.muted) }), volume: Math.min(1, Math.max(0, pref.volume)) });
  }
  return { version: 1, active: current.active, solo: allowed.has(current.soloStem) || (current.active && validSoloId(current.soloStem)) ? current.soloStem : null, lanes };
}

function restoreStemMixer(value, stemsResult) {
  state.stemMixMemory = null;
  if (value?.version !== 1) return;
  const allowed = stemLaneModes(stemsResult);
  const laneParents = stemLaneParents(stemsResult);
  const players = new Map();
  for (const row of Array.isArray(value.lanes) ? value.lanes : []) {
    if (!validSoloId(row?.id) || !Number.isFinite(row.volume)) continue;
    const mode = allowed.get(row.id) || (["base","component"].includes(row.mode) ? row.mode : null);
    if (!mode || (mode !== "solo" && typeof row.muted !== "boolean")) continue;
    if (!allowed.has(row.id) && (value.active !== true || !restrictedStemSetting(mode, row))) continue;
    if (mode === "component" && !laneParents.has(row.id)) {
      // Version-one saves written before parent persistence omitted the
      // canonical decomposition parent. Do not guess for unknown parts.
      const inferred = ["piano","guitar","other_residual"].includes(row.id) ? "other"
        : ["vocals_lead","vocals_backing"].includes(row.id) ? "vocals" : null;
      const parent = validSoloId(row.parent) && row.parent !== row.id ? row.parent : inferred;
      if (parent) laneParents.set(row.id, parent);
    }
    allowed.set(row.id, mode);
    players.set(row.id, { muted: mode !== "solo" && row.muted, volume: Math.max(0, Math.min(1, row.volume)) });
  }
  state.stemMixMemory = { soloStem: allowed.has(value.solo) || (value.active === true && validSoloId(value.solo)) ? value.solo : null, active: value.active === true, players, laneModes: allowed, laneParents };
}

function isSourcePlaybackMode() {
  return state.currentView === "song" && state.editorPanel === "arrange" && !state.useStemMixPlayback;
}

function previewStemByName() {
  const stems = state.audioPreview?.stems?.ok && Array.isArray(state.audioPreview.stems.stems)
    ? state.audioPreview.stems.stems
    : [];
  return new Map(stems.map((stem) => [stem.name, stem]));
}

function hasCompletePreviewStems(stems, previewStems = previewStemByName(), preview = state.audioPreview) {
  if (!preview || !stems.length) {
    return true;
  }
  return stems.every((stem) => {
    const matching = previewStems.get(stem.name);
    return matching?.url && (matching.path || window.chordPilot?.isWebRuntime)
      && (!matching.source_path || matching.source_path === stem.path)
      && (matching.source_content_sha256 == null && stem.content_sha256 == null ||
        typeof matching.source_content_sha256 === "string" &&
        typeof stem.content_sha256 === "string" &&
        matching.source_content_sha256.toLowerCase() === stem.content_sha256.toLowerCase());
  });
}

function restrictedStemSetting(mode, setting) {
  if (!setting) return false;
  if (mode === "component") return !setting.muted;
  return mode === "base" && (setting.muted ||
    (Number.isFinite(setting.volume) && setting.volume !== defaultStemVolume));
}

// Preflight before replacing the playable master or clearing its working lanes.
// An unselected audition-only lane can use the existing fallback, but any
// selected solo, mixed component, base mute or custom gain cannot use a full mix.
function missingRestrictedMixLanes() {
  const mix=stemMixSnapshot();
  // The consolidated analysis panel honors saved restrictions even on
  // older sessions whose explicit mixer activation flag is false.
  if (isSourcePlaybackMode()) return [];
  return [...mix.players].filter(([name,pref]) =>
    !state.stemPlayers.some(player=>player.stem.name===name) &&
    restrictedStemSetting(mix.laneModes.get(name),pref)).map(([name])=>name);
}

function clearMissingMixRestriction(name) {
  if (!missingRestrictedMixLanes().includes(name)) return false;
  state.stemMixMemory?.players.delete(name);
  state.stemMixMemory?.laneModes?.delete(name);
  state.stemMixMemory?.laneParents?.delete(name);
  applyStemMix();
  return true;
}

function missingRestrictedPreviewStem(bundle, preview) {
  const mix = stemMixSnapshot();
  if (!bundle?.ok) {
    const activeSolo = state.soloStem || (mix.active ? mix.soloStem : null);
    if (validSoloId(activeSolo)) return activeSolo;
    return mix.active ? [...mix.players].find(([name,pref]) =>
      restrictedStemSetting(mix.laneModes.get(name),pref))?.[0] || null : null;
  }
  const matches = new Map((preview?.stems?.stems || []).map(row => [row.name, row]));
  const baseRows = StemManifest.preferredRows(bundle.stems).filter(StemManifest.usable);
  const modes = new Map([...mix.laneModes, ...stemLaneModes(bundle)]);
  const activeSolo = state.soloStem || mix.soloStem;
  const soloMode = modes.get(activeSolo);
  // Any selected or restored solo must stay intact: require a usable bundle
  // row, matching preview audio for that solo, and all usable base lanes.
  const requireSolo = Boolean(activeSolo) && (
    ["base", "component", "solo"].includes(soloMode) ||
    !state.stemPlayers.some(player => player.stem.name === activeSolo)
  );
  if (requireSolo) {
    const soloRow = StemManifest.preferredRows([...(bundle.stems || []), ...(bundle.extra_stems || [])])
      .find(row => row.name === activeSolo && StemManifest.usable(row));
    if (!soloRow || !hasCompletePreviewStems([soloRow], matches, preview)) return activeSolo;
    const missingBase = baseRows.find(row => !hasCompletePreviewStems([row], matches, preview));
    if (missingBase) return missingBase.name;
  }
  const restrictedNames = [...mix.players]
    .filter(([name, setting]) => restrictedStemSetting(modes.get(name), setting))
    .map(([name]) => name);
  if (!requireSolo && !restrictedNames.length) return null;
  if (!requireSolo && mix.active) {
    const usableRows = new Map(StemManifest.preferredRows([...(bundle.stems || []), ...(bundle.extra_stems || [])])
      .filter(StemManifest.usable).map(row => [row.name, row]));
    const missingRestricted = restrictedNames.find(name =>
      !usableRows.has(name) || !hasCompletePreviewStems([usableRows.get(name)], matches, preview));
    if (missingRestricted) return missingRestricted;
  }
  const components = StemManifest.preferredRows(bundle.extra_stems).filter(row =>
    StemManifest.usable(row) && modes.get(row.name) === "component" && restrictedStemSetting("component", mix.players.get(row.name)));
  const required = [...baseRows, ...components];
  return required.find(row => !hasCompletePreviewStems([row], matches, preview))?.name || null;
}

function createStemPlayers(stemsResult, previousMix = stemMixSnapshot()) {
  // A stem preparation may replace a take while its preview is playing.
  // Unlike an optional lane omitted when the preview was first encoded, an
  // already selected transformed solo must not fall back to other audio.
  const oldSolo = state.stemPlayers.find(player => player.stem.name === previousMix.soloStem);
  const activePreviewSolo = Boolean(state.audioPreview && previousMix.soloStem
    && state.soloStem === previousMix.soloStem && (!oldSolo || oldSolo.stem.source_path));
  // Rebuilding a live timeline must not send a temporary unmute to the decoder.
  clearStems({ preserveMasterMute: Boolean(stemsResult?.ok) });
  if (!stemsResult || !stemsResult.ok) {
    return false;
  }

  const lanes = new Map((StemManifest.withStemManifest(stemsResult).manifest?.lanes || [])
    .map(lane => [lane.id, lane]));
  state.stemMixMemory = { ...previousMix, previewOmittedSolo: false,
    laneModes: new Map([...(previousMix.laneModes || []), ...[...lanes].map(([name,lane])=>[name,lane.mode])]),
    laneParents: new Map([...(previousMix.laneParents || []), ...stemLaneParents(stemsResult)]) };
  state.useStemMixPlayback = Boolean(previousMix.active);
  const stems = StemManifest.preferredRows(stemsResult.stems);
  const previewStems = previewStemByName();
  const removedSolo = previousMix.active && validSoloId(previousMix.soloStem) && !lanes.has(previousMix.soloStem);
  if (!hasCompletePreviewStems(stems.filter(StemManifest.usable), previewStems)) {
    if (removedSolo || (activePreviewSolo && lanes.has(previousMix.soloStem))) state.soloStem = previousMix.soloStem;
    const warning = state.previewStemWarning;
    if (warning?.preview !== state.audioPreview || warning?.bundle !== stemsResult || warning?.solo !== state.soloStem) {
      appendLog?.(state.soloStem
        ? "stems: selected preview take unavailable; full mix kept muted"
        : "stems: using transposed preview mix because matching preview stems are unavailable");
      state.previewStemWarning = {preview: state.audioPreview, bundle: stemsResult, solo: state.soloStem};
    }
    return false;
  }
  state.previewStemWarning = null;

  const seen = new Set();
  stems.forEach((sourceStem) => {
    if (!sourceStem?.url || !StemManifest.usable(sourceStem) || seen.has(sourceStem.name)) return;
    seen.add(sourceStem.name);
    const previewStem = previewStems.get(sourceStem.name);
    const stem = previewStem ? { ...sourceStem, ...previewStem } : sourceStem;
    const previous = previousMix.players.get(stem.name);
    const audio = new Audio(stem.url);
    audio.preload = "auto";
    const player = {
      stem,
      audio,
      lane: lanes.get(stem.name),
      soloBtn: null,
      muteBtn: null,
      muted: previous?.muted || false,
      volume: Number.isFinite(Number(previous?.volume)) ? Number(previous.volume) : defaultStemVolume
    };
    state.stemPlayers.push(player);
  });
  const extraStems = StemManifest.preferredRows(stemsResult.extra_stems);
  extraStems.forEach((sourceStem) => {
    if (!sourceStem?.url || !StemManifest.usable(sourceStem) || seen.has(sourceStem.name)
        || !hasCompletePreviewStems([sourceStem], previewStems)) return;
    seen.add(sourceStem.name);
    const previewStem = previewStems.get(sourceStem.name);
    const stem = previewStem ? { ...sourceStem, ...previewStem } : sourceStem;
    const previous = previousMix.players.get(stem.name);
    const audio = new Audio(stem.url);
    audio.preload = "auto";
    state.stemPlayers.push({
      stem,
      audio,
      isExtra: true,
      lane: lanes.get(stem.name),
      soloBtn: null,
      muteBtn: null,
      muted: previous ? previous.muted : true,
      volume: Number.isFinite(Number(previous?.volume)) ? Number(previous.volume) : defaultStemVolume
    });
  });
  // Preserve a known original lane selection even if its file is missing.
  // An explicit solo must not become an unrestricted mix during restore.
  if (previousMix.soloStem && (removedSolo || state.stemPlayers.some((player) => player.stem.name === previousMix.soloStem)
    || ((!state.audioPreview || activePreviewSolo) && lanes.has(previousMix.soloStem)))) {
    state.soloStem = previousMix.soloStem;
  } else if (state.audioPreview && previousMix.soloStem) {
    state.stemMixMemory.previewOmittedSolo = true;
  }
  for (const player of state.stemPlayers) {
    player.audio.volume = Math.max(0, Math.min(1, player.volume * (state.masterVolume ?? 1)));
    setPlayerPlaybackRate(player, Number(state.playbackRate) || 1);
  }
  renderTableStemMixer();
  return state.stemPlayers.length > 0;
}

function createStemVolumeInput(player, output = null) {
  const input = document.createElement("input");
  input.className = "lane-volume";
  input.type = "range";
  input.min = "0";
  input.max = "1";
  input.step = "0.01";
  input.value = String(player.volume);
  input.title = `${stemLaneLabel(player.stem.name, state.stemPlayers.some(item => item.isExtra), player.lane?.role, player.lane?.model)} volume`;
  input.setAttribute("aria-label", input.title);
  input.setAttribute("aria-valuetext", `${Math.round(player.volume * 100)}%`);
  if (output) output.textContent = `${Math.round(player.volume * 100)}%`;
  // Rebuilt timeline lanes must not retain detached sliders.
  player.volumeControls = (player.volumeControls || []).filter(control => control.input.isConnected);
  player.volumeControls.push({ input, output });
  input.addEventListener("input", () => setStemVolume(player, input.value));
  return input;
}

function renderTableStemMixer() {
  const mixer = elements.tableStemMixer;
  if (!mixer) return;
  mixer.replaceChildren();
  mixer.hidden = !state.stemPlayers.length;
  if (mixer.hidden) return;
  const title = document.createElement("strong");
  title.textContent = "Stem volumes";
  mixer.append(title);
  state.stemPlayers.forEach(player => {
    const label = document.createElement("label");
    label.className = "table-stem-volume";
    const name = document.createElement("span");
    name.textContent = stemLaneLabel(player.stem.name, state.stemPlayers.some(item => item.isExtra), player.lane?.role, player.lane?.model);
    const output = document.createElement("output");
    label.append(name, createStemVolumeInput(player, output), output);
    mixer.append(label);
  });
}

function ensureStemPlayersForTimeline(stemsResult) {
  if (state.stemPlayers.length || !stemsResult?.ok) {
    return false;
  }
  const created = createStemPlayers(stemsResult);
  // A zero-player rebuild still has to arm the saved mix restrictions.
  // renderTimeline only reapplies the mix when a playable lane exists.
  if (!created) applyStemMix({ redraw: true });
  return created;
}

function renderStems(stemsResult) {
  const previousMix = stemMixSnapshot();
  if (!stemsResult?.ok && previousMix.active && (validSoloId(previousMix.soloStem) ||
      [...previousMix.players].some(([name,pref])=>restrictedStemSetting(previousMix.laneModes.get(name),pref)))) {
    // Fast reanalysis or a failed replacement can omit the whole bundle.
    // Keep the explicit audition silent until the user clears it.
    createStemPlayers({ ok: true, stems: [] }, previousMix);
    renderTimeline({ stemsReady: true });
    applyStemMix();
    return;
  }
  if (!stemsResult) {
    clearStems();
    renderTimeline();
    return;
  }

  if (!stemsResult.ok) {
    clearStems();
    appendLog(`stems: ${stemsResult.error || "Stem separation unavailable"}`);
    renderTimeline();
    return;
  }

  const stems = Array.isArray(stemsResult.stems) ? stemsResult.stems : [];
  appendLog(`stems: ${stems.length} ready in arrangement lanes`);
  createStemPlayers(stemsResult);

  applyMasterVolume();
  applyPlaybackRate();
  syncStemTimes({ isSeek: true });
  renderTimeline({ stemsReady: true });
  applyStemMix();
}

function setStemVolume(player, value) {
  if (!player) {
    return;
  }
  const volume = Number(value);
  player.volume = Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0;
  player.volumeControls = (player.volumeControls || []).filter(control => control.input.isConnected);
  player.volumeControls.forEach(({ input, output }) => {
    input.value = String(player.volume);
    input.setAttribute("aria-valuetext", `${Math.round(player.volume * 100)}%`);
    if (output) output.textContent = `${Math.round(player.volume * 100)}%`;
  });
  enableStemMixPlayback();
  applyMasterVolume();
  return applyStemMix();
}

function audibleStemPlayers(solo = state.soloStem) {
  // An active missing component is still a restriction. Its combined parent
  // would put the muted sibling back into the mix after a timeline rebuild.
  const missingParents = new Set(!solo && state.useStemMixPlayback
    ? [...(state.stemMixMemory?.players || [])].filter(([name, setting]) =>
      !state.stemPlayers.some(player => player.stem.name === name) &&
      !(state.stemMixMemory?.previewOmittedSolo && state.stemMixMemory.soloStem === name) &&
      state.stemMixMemory?.laneModes?.get(name) === "component" && !setting.muted)
      .map(([name]) => state.stemMixMemory?.laneParents?.get(name)) : []);
  // A legacy custom component with no known parent cannot safely fall back
  // to any combined lane. Keep the explicit restriction until cleared.
  if (missingParents.has(undefined)) return [];
  return StemManifest.mixStemPlayers(state.stemPlayers, solo)
    .filter(player => !missingParents.has(player.stem.name));
}

function isStemAudible(player) {
  return audibleStemPlayers().includes(player);
}

function updateStemControlState(player, solo) {
  const selected = player.stem.name === solo;
  player.soloBtn?.classList.toggle("active-control", selected);
  player.muteBtn?.classList.toggle("active-control", player.muted);
  player.soloBtn?.setAttribute?.("aria-pressed", String(selected));
  player.muteBtn?.setAttribute?.("aria-pressed", String(Boolean(player.muted)));
}

function applyStemMix({ redraw = false } = {}) {

  const request = ++stemPlaybackRequest;
  const solo = state.soloStem;
  if (state.missingSoloControl) state.missingSoloControl.button.hidden = state.missingSoloControl.name !== solo;
  const hasStems = state.stemPlayers.length > 0;
  if (isSourcePlaybackMode()) {
    elements.audioPlayer.muted = false;
    state.stemPlayers.forEach((player) => {
      player.audio.pause();
      updateStemControlState(player, solo);
    });
    return;
  }

  const audiblePlayers = audibleStemPlayers(solo);
  // The full recording cannot honor explicit mix mutes, changed lane gains, or a selected component.
  // Only an unrestricted normal mix may fall back to that recording.
  const restrictedMix = state.stemPlayers.some(player =>
    restrictedStemSetting(player.lane?.mode || (player.isExtra ? "solo" : "base"), player)) ||
    // A missing lane still has its saved restrictions. Falling back to the
    // full mix would reintroduce that instrument or ignore its saved gain.
    [...(state.stemMixMemory?.players || [])].some(([name, setting]) =>
      !state.stemPlayers.some(player => player.stem.name === name) &&
      restrictedStemSetting(state.stemMixMemory?.laneModes?.get(name), setting));
  const playing = new Set(audiblePlayers);
  state.stemPlayers.forEach((player) => {
    const audible = playing.has(player);
    player.audio.muted = !audible;
    updateStemControlState(player, solo);

    if (!audible) player.audio.pause();
  });

  if (elements.audioPlayer.paused || elements.audioPlayer.seeking || elements.audioPlayer.readyState < 3) {
    if (!elements.audioPlayer.paused) pauseStems();
    // The master clocks stem playback. Arm its mute before native play can
    // output frames while the renderer's play event is still queued.
    elements.audioPlayer.muted = hasStems || restrictedMix || Boolean(solo);
    return Promise.resolve(false);
  }

  if (!audiblePlayers.length) {
    elements.audioPlayer.muted = hasStems || restrictedMix || Boolean(solo);
    if (redraw) return Promise.resolve(false);
    if (solo && !state.stemPlayers.some(player => player.stem.name === solo) && typeof appendLog === "function") {
      appendLog(`stems: ${stemLaneLabel(solo)} unavailable; prepare stems again or select another lane. Full mix kept muted.`);
    } else if (!hasStems && restrictedMix && typeof appendLog === "function") {
      appendLog("stems: no lanes available for the saved mix. Prepare stems again to play it. Full mix kept muted.");
    }
    return Promise.resolve(false);
  }

  // Keep the source muted while stem mix is starting to prevent double playback / phasing.
  elements.audioPlayer.muted = true;
  // Calling play() at EOF restarts a shorter recording from zero. Keep
  // that lane silent until the user seeks back inside its duration.
  const inRange = audiblePlayers.filter(({audio}) =>
    !Number.isFinite(audio.duration) || elements.audioPlayer.currentTime < audio.duration);
  if (!inRange.length) return Promise.resolve(false);
  const starting = inRange.some(player => player.audio.paused);
  return Promise.all(inRange.map(async (player) => {
    // A mixer change must not hard-seek lanes that are already playing.
    // Newly started lanes still align immediately to the master clock.
    syncStemTime(player, { isSeek: player.audio.paused !== false });
    try {
      await player.audio.play();
      return true;
    } catch (_error) {
      return false;
    }
  })).then((results) => {
    if (request !== stemPlaybackRequest || isSourcePlaybackMode() || elements.audioPlayer.paused || elements.audioPlayer.seeking || elements.audioPlayer.readyState < 3) {
      return false;
    }
    const stemStarted = results.some(Boolean);
    elements.audioPlayer.muted = stemStarted || restrictedMix || Boolean(solo);
    // Starting from pause or soloing a new lane can stall its decoder without
    // producing another seeked event on the master.
    if (starting && stemStarted) settleStemSeek({ afterStart: true });
    if (!stemStarted && solo && state.soloStem === solo &&
        audiblePlayers.some(player => player.stem.name === solo && player.audio.error)) {
      if (typeof appendLog === "function") {
        appendLog(`stems: ${stemLaneLabel(solo)} unavailable; prepare stems again or select another lane. Full mix kept muted.`);
      }
      return false;
    }
    if (!stemStarted && elements.audioPlayer.muted && typeof appendLog === "function") {
      appendLog("stems: selected audio could not start; full mix kept muted");
    }
    return stemStarted;
  }).catch(() => {
    if (request === stemPlaybackRequest && !isSourcePlaybackMode() && !elements.audioPlayer.paused && !elements.audioPlayer.seeking && !(elements.audioPlayer.readyState < 3)) {
      elements.audioPlayer.muted = restrictedMix || Boolean(solo);
    }
    return false;
  });
}

function setPlayerPlaybackRate(player, rate) {
  if (typeof setMediaPlaybackRate === "function") {
    setMediaPlaybackRate(player.audio, rate);
  } else {
    try {
      player.audio.playbackRate = rate;
      player.audio.defaultPlaybackRate = rate;
    } catch (_error) {}
  }
}

function syncStemTime(player, { isSeek = false } = {}) {
  const masterTime = Number(elements.audioPlayer?.currentTime) || 0;
  const stemTime = Number(player.audio?.currentTime) || 0;
  const drift = stemTime - masterTime;
  const baseRate = Math.max(0.05, Number(elements.audioPlayer?.playbackRate || state.playbackRate) || 1);

  if (isSeek || elements.audioPlayer?.paused) {
    if (Math.abs(drift) > 0.01 && !player.audio?.seeking) {
      player.audio.currentTime = masterTime;
    }
    setPlayerPlaybackRate(player, baseRate);
    return;
  }

  // Catastrophic drift (> 0.4s) - e.g. background tab or severe system lag
  if (Math.abs(drift) > 0.4) {
    const now = Date.now();
    if (!player.audio?.seeking && (!player._lastHardSeek || now - player._lastHardSeek > 1500)) {
      player._lastHardSeek = now;
      player.audio.currentTime = masterTime;
      setPlayerPlaybackRate(player, baseRate);
    }
    return;
  }

  // Micro-rate adjustment (PLL slewing) to eliminate drift smoothly without audio seeks/dropouts
  if (drift < -0.025) {
    const slew = Math.min(1.05, 1.0 + Math.abs(drift) * 0.25);
    setPlayerPlaybackRate(player, baseRate * slew);
  } else if (drift > 0.025) {
    const slew = Math.max(0.95, 1.0 - Math.abs(drift) * 0.25);
    setPlayerPlaybackRate(player, baseRate * slew);
  } else {
    setPlayerPlaybackRate(player, baseRate);
  }
}

function syncStemTimes({ isSeek = false } = {}) {
  if (isSeek) stopStemSeekCheck();
  else if (stemSeekTimer !== null || elements.audioPlayer?.seeking) return;
  if (!state.stemPlayers.length) {
    return;
  }
  state.stemPlayers.forEach((player) => {
    if (!isStemAudible(player)) return;
    const { audio } = player;
    // Seeking clears HTMLMediaElement.ended, but does not resume playback.
    // Leave a shorter file parked at its end until it is in range again.
    if (audio.ended) {
      if (!isSeek || elements.audioPlayer.currentTime >= audio.duration) return;
      audio.currentTime = elements.audioPlayer.currentTime;
      syncStemTime(player, { isSeek: true });
      if (!elements.audioPlayer.paused && !elements.audioPlayer.seeking && !(elements.audioPlayer.readyState < 3) && !isSourcePlaybackMode() && !audio.muted && !audio.error) {
        audio.play().catch(() => {});
      }
      return;
    }
    syncStemTime(player, { isSeek });
  });
}

function playStems() {
  if (isSourcePlaybackMode()) {
    pauseStems();
    elements.audioPlayer.muted = false;
    return Promise.resolve(false);
  }
  return applyStemMix();
}

function pauseStems() {
  // A delayed play rejection must not change the mute state after a hold.
  stemPlaybackRequest++;
  stopStemSeekCheck();
  state.stemPlayers.forEach((player) => {
    player.audio.pause();
    setPlayerPlaybackRate(player, Number(state.playbackRate) || 1);
  });
}
