let studyPlayback = { players: [], generation: 0, frame: null, loop: false, range: null };

// A pending play() is also owned by the Passage Lab transport: Space stops it.
function isStudyPlaying() { return studyPlayback.players.length > 0; }
function stopStudyPlayback() {
  studyPlayback.generation += 1;
  if (studyPlayback.frame !== null) cancelAnimationFrame(studyPlayback.frame);
  studyPlayback.players.forEach((player) => { player.pause(); player.src = ""; });
  studyPlayback.players = []; studyPlayback.frame = null;
}
function applyStudyPlaybackSettings() {
  studyPlayback.players.forEach((player) => {
    player.volume = Math.max(0, Math.min(1, Number(state.masterVolume) || 0));
    const rate = Math.max(.5, Math.min(2, Number(state.playbackRate) || 1));
    if (typeof setMediaPlaybackRate === "function") setMediaPlaybackRate(player, rate);
    else player.playbackRate = rate;
  });
}
async function playStudySelection({ loop = false } = {}) {
  if(typeof stopTranscriptionListen==='function')stopTranscriptionListen();
  const draft = state.study.draft;
  const error = studyRangeError(draft.start, draft.end, studyDuration());
  if (error) { setStudyMessage(error); return false; }
  stopStudyPlayback();
  const generation = studyPlayback.generation;
  const sources = studyOriginalSources();
  if (!draft.sources.length || draft.sources.some((name) => !sources[name]?.url || sources[name]?.exists === false)) {
    setStudyMessage("Selected audio sources are unavailable. Prepare stems or choose Full Mix."); return false;
  }
  elements.audioPlayer.pause(); pauseStems(); stopMetronome();
  const range = [draft.start, draft.end];
  const sourceNames = [...draft.sources];
  const ref = StemManifest.takeIdentity;
  const refs = sourceNames.map(name => ref(sources[name]));
  const currentTake = () => {
    const latest = studyOriginalSources();
    if (sourceNames.every((name, i) => refs[i] === ref(latest[name]))) return true;
    stopStudyPlayback();
    setStudyMessage("A selected source take changed. Play the selection again.");
    return false;
  };
  const players = draft.sources.map((name) => {
    const player = new Audio(sources[name].url); player.preload = "auto";
    player.currentTime = range[0];
    const coversRange = () => {
      if (generation !== studyPlayback.generation) return false;
      if (Number.isFinite(player.duration) && (player.duration <= range[0] || player.duration + 0.05 < range[1])) {
        stopStudyPlayback(); setStudyMessage(`Source ${name} does not cover this interval.`); return false;
      }
      return true;
    };
    player.addEventListener("durationchange", coversRange);
    player.addEventListener("loadedmetadata", () => {
      if (coversRange()) player.currentTime = range[0];
    });
    player.addEventListener("error", () => {
      if (generation === studyPlayback.generation) { stopStudyPlayback(); setStudyMessage(`Unable to play source ${name}.`); }
    });
    return player;
  });
  studyPlayback.players = players; studyPlayback.range = range; studyPlayback.loop = loop;
  applyStudyPlaybackSettings();
  // Media events keep the interval bounded when a background tab suspends animation frames.
  let priming = players.length > 1;
  function stopEarlyEnd() {
    const early = players.findIndex(player => player.ended && player.currentTime + 0.05 < range[1]);
    if (early === -1) return false;
    stopStudyPlayback();
    setStudyMessage(`Source ${sourceNames[early]} ended before the selected interval.`);
    return true;
  }
  async function releaseTogether() {
    // A decoder can buffer again on the second play(), after initial priming.
    // Keep every lane muted and disable boundary/drift handling until all play
    // promises resolve. Rewind any silently advanced decoder to the same start.
    await Promise.all(players.map(player => player.play()));
    if (generation !== studyPlayback.generation || !currentTake()) {
      players.forEach(player => player.pause()); return false;
    }
    if (stopEarlyEnd()) return false;
    players.forEach(player => { player.currentTime = range[0]; });
    // At a short file tail, a fast decoder may reach EOF while another
    // buffers. Seeking an ended media element does not resume playback.
    const paused = players.filter(player => player.paused);
    if (paused.length) {
      await Promise.all(paused.map(player => player.play()));
      if (generation !== studyPlayback.generation || !currentTake()) {
        players.forEach(player => player.pause()); return false;
      }
      if (stopEarlyEnd()) return false;
      players.forEach(player => { player.currentTime = range[0]; });
      // Do not retry indefinitely or publish a partially playing comparison.
      if (players.some(player => player.paused)) throw new Error("Unable to start all selected sources together.");
    }
    players.forEach(player => { player.muted = false; });
    priming = false;
    return true;
  }
  async function restartTogether() {
    priming = true;
    // Seeking the loop start may require another network range or decoder fill.
    // Keep the first ready lane silent and stationary while another refills.
    players.forEach(player => { player.pause(); player.muted = true; player.currentTime = range[0]; });
    await Promise.all(players.map(async player => { await player.play(); player.pause(); }));
    if (generation !== studyPlayback.generation || !currentTake()) return false;
    players.forEach(player => { player.currentTime = range[0]; });
    return releaseTogether();
  }
  const checkBoundary = () => {
    if (generation !== studyPlayback.generation) return;
    if (!currentTake() || stopEarlyEnd() || priming) return;
    if (!players.some(player => player.currentTime >= range[1] || player.ended)) return;
    if (!loop) { stopStudyPlayback(); return; }
    if (players.length > 1) {
      restartTogether().catch(() => { if (generation === studyPlayback.generation) { stopStudyPlayback(); setStudyMessage("Selection playback failed."); } });
      return;
    }
    players.forEach((player) => { player.currentTime = range[0]; });
    Promise.all(players.map((player) => player.play())).then(() => {
      if (generation !== studyPlayback.generation || !currentTake()) players.forEach((player) => player.pause());
    }).catch(() => { if (generation === studyPlayback.generation) { stopStudyPlayback(); setStudyMessage("Selection playback failed."); } });
  };
  players.forEach(player => player.addEventListener("timeupdate", checkBoundary));
  players.forEach(player => player.addEventListener("ended", checkBoundary));
  try {
    if (priming) {
      // Start each decoder under the original user gesture, but do not let the
      // first ready lane consume the passage while another one is still loading.
      await Promise.all(players.map(async player => {
        player.muted = true;
        await player.play();
        player.pause();
      }));
      if (generation !== studyPlayback.generation || !currentTake()) return false;
      players.forEach(player => { player.currentTime = range[0]; });
      if (!await releaseTogether()) return false;
    } else {
      await Promise.all(players.map((player) => player.play()));
      if (generation !== studyPlayback.generation || !currentTake()) { players.forEach((player) => player.pause()); return false; }
    }
    const tick = () => {
      if (generation !== studyPlayback.generation) return;
      const master = players[0];
      checkBoundary();
      if (generation !== studyPlayback.generation) return;
      if (priming) { studyPlayback.frame = requestAnimationFrame(tick); return; }
      if(typeof syncPrototypeStudyCursor==='function')syncPrototypeStudyCursor(master.currentTime);
      if (!master.ended) {
        players.slice(1).forEach((player) => {
          if (Math.abs(player.currentTime - master.currentTime) > .08) player.currentTime = master.currentTime;
        });
      }
      studyPlayback.frame = requestAnimationFrame(tick);
    };
    studyPlayback.frame = requestAnimationFrame(tick);
    setStudyMessage(loop ? "Looping selected original audio. Space or Stop ends playback." : "Playing selected original audio.");
    return true;
  } catch (error) {
    players.forEach((player) => player.pause());
    if (generation === studyPlayback.generation) { stopStudyPlayback(); setStudyMessage(`Selection playback failed: ${error.message}`); }
    return false;
  }
}
