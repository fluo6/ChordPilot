let metronomeContext = null;
let pianoOutput = null;
let metronomeTimer = null;
const metronomeScheduledTicks = new Map();

const METRONOME_INTERVAL_MS = 25;
const METRONOME_LOOKAHEAD_SECONDS = 0.18;

function metronomeBeatsPerBar(bar) {
  const beats = Number(String(bar?.time_signature || state.chart?.time_signature || elements.timeInput?.value || "4/4").split("/")[0]);
  return Math.max(1, Math.min(16, Number.isFinite(beats) ? beats : 4));
}

function metronomeSecondsPerBeat() {
  // The scheduler converts recording seconds to preview seconds once.
  const previewRate = Number(state.audioPreview?.tempoRate) || 1;
  const target = Number(state.chart?.tempo || elements.tempoInput?.value) || 120;
  // The written tempo can remain changed after restoring original audio.
  // A known recording tempo is authoritative with or without a preview.
  const source = Number(state.chart?.detected_tempo) || Number(state.chart?.native_tempo);
  const tempo = Math.max(30, Math.min(260, source || target / previewRate));
  return 60 / tempo;
}

function ensureMetronomeContext(feature = "Metronome") {
  if (!metronomeContext) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextClass) {
      setStatus(`${feature} is not available in this browser`);
      return null;
    }
    metronomeContext = new AudioContextClass();
  }
  if (metronomeContext.state === "suspended") {
    metronomeContext.resume().catch(() => {});
  }
  return metronomeContext;
}

async function playPianoNote(midi, levelDb = 0) {
  return playPianoNotes([midi], { [midi]: levelDb });
}

async function playPianoNotes(notes, levelsDb = {}) {
  const midis = [...new Set((Array.isArray(notes) ? notes : []).filter((midi) => Number.isInteger(midi) && midi >= 21 && midi <= 108))];
  if (!midis.length) return;
  const amplitudes = new Map(midis.map(midi => [midi,
    10 ** (Math.max(-80, Math.min(0, Number.isFinite(levelsDb[midi]) ? levelsDb[midi] : 0)) / 20)]));
  const normalization = Math.sqrt(Math.max(1, [...amplitudes.values()].reduce((sum, amplitude) => sum + amplitude ** 2, 0)));
  const volume = Math.max(0, Math.min(1, Number(state.masterVolume ?? 1) || 0));
  if (!volume) return;
  const context = ensureMetronomeContext("Note playback");
  if (!context) return;
  if (!pianoOutput) {
    pianoOutput = context.createDynamicsCompressor();
    pianoOutput.threshold.value = -4;
    pianoOutput.knee.value = 6;
    pianoOutput.ratio.value = 12;
    pianoOutput.attack.value = .003;
    pianoOutput.release.value = .18;
    pianoOutput.connect(context.destination);
  }
  const voices = midis.map((midi) => {
    // Recordings every minor third keep pitch shifts within one semitone.
    const sampleMidi = 21 + Math.round((midi - 21) / 3) * 3;
    const sampleNote = { 0: "C", 3: "Ds", 6: "Fs", 9: "A" }[sampleMidi % 12];
    const sampleOctave = Math.floor(sampleMidi / 12) - 1;
    const audio = new Audio(`./piano-samples/${sampleNote}${sampleOctave}.mp3`);
    audio.preservesPitch = false;
    audio.playbackRate = 2 ** ((midi - sampleMidi) / 12);
    audio.defaultPlaybackRate = audio.playbackRate;
    const source = context.createMediaElementSource(audio);
    const gain = context.createGain();
    const bassPresence = Math.max(0, Math.min(1, (65 - midi) / 24));
    const peak = volume * 0.85 * (1 + bassPresence * 0.5) * amplitudes.get(midi) / normalization;
    gain.gain.setValueAtTime(peak, context.currentTime);
    source.connect(gain); gain.connect(pianoOutput);
    let timer = null;
    const cleanup = () => {
      clearTimeout(timer);
      audio.onended = null; audio.oncanplay = null; audio.onerror = null;
      audio.pause(); source.disconnect(); gain.disconnect();
    };
    audio.onended = cleanup;
    const ready = audio.readyState >= 3 ? Promise.resolve() : new Promise((resolve, reject) => {
      audio.oncanplay = resolve;
      audio.onerror = () => reject(new Error("Piano recording could not be loaded"));
      audio.load();
    });
    return { audio, gain, peak, ready, cleanup, setTimer(value) { timer = value; } };
  });
  try {
    await Promise.all(voices.map((voice) => voice.ready));
    await Promise.all(voices.map((voice) => voice.audio.play()));
    const start = context.currentTime;
    voices.forEach((voice) => {
      voice.gain.gain.setValueAtTime(voice.peak, start + 2);
      voice.gain.gain.exponentialRampToValueAtTime(0.0001, start + 2.5);
      voice.setTimer(setTimeout(voice.cleanup, 2600));
    });
  } catch (error) {
    voices.forEach((voice) => voice.cleanup());
    setStatus(`Piano note could not be played: ${error.message}`);
  }
}

function applyMetronomeSettings() {
  state.metronomeEnabled = Boolean(state.metronomeEnabled);
  state.metronomeVolume = Math.max(0, Math.min(1, Number(state.metronomeVolume) || 0));
  elements.metronomeEnabledInput.checked = state.metronomeEnabled;
  elements.metronomeRateInput.value = state.metronomeRate;
  elements.metronomeVolumeInput.value = String(state.metronomeVolume);
  elements.metronomeVolumeText.textContent = `${Math.round(state.metronomeVolume * 100)}%`;
  elements.metronomeVolumeInput.disabled = !state.metronomeEnabled;
  if (state.metronomeEnabled && !elements.audioPlayer.paused) {
    startMetronome();
  } else if (!state.metronomeEnabled) {
    stopMetronome();
  }
}

function setMetronomeEnabled(value) {
  state.metronomeEnabled = Boolean(value);
  resetMetronomeSchedule();
  applyMetronomeSettings();
  setStatus(state.metronomeEnabled ? "Metronome on" : "Metronome off");
}

function setMetronomeVolume(value) {
  state.metronomeVolume = Number(value);
  cancelPendingMetronomeTicks();
  applyMetronomeSettings();
}

function setMetronomeRate(value) {
  state.metronomeRate = value === "bar" ? "bar" : "beat";
  cancelPendingMetronomeTicks();
  applyMetronomeSettings();
}

function cancelPendingMetronomeTicks() {
  if (!metronomeContext) return;
  // Preserve already sounded ticks, but cancel queued ones when rate changes or media stalls.
  for (const [key, tick] of metronomeScheduledTicks) {
    if (tick.startTime > metronomeContext.currentTime) {
      tick.oscillator?.stop();
      metronomeScheduledTicks.delete(key);
    }
  }
}

function resetMetronomeSchedule() {
  for (const tick of metronomeScheduledTicks.values()) {
    if (tick.startTime > metronomeContext.currentTime) tick.oscillator?.stop();
  }
  metronomeScheduledTicks.clear();
}

function startMetronome() {
  if (!state.metronomeEnabled || elements.audioPlayer.paused) {
    return;
  }
  const context = ensureMetronomeContext();
  if (!context) {
    return;
  }
  if (!metronomeTimer) {
    metronomeTimer = window.setInterval(scheduleMetronomeTicks, METRONOME_INTERVAL_MS);
  }
  scheduleMetronomeTicks();
}

function stopMetronome() {
  if (metronomeTimer) {
    window.clearInterval(metronomeTimer);
    metronomeTimer = null;
  }
  resetMetronomeSchedule();
}

function scheduleMetronomeTicks() {
  if (!state.metronomeEnabled || elements.audioPlayer.paused) {
    stopMetronome();
    return;
  }

  // A seeking media element may expose the requested time before the new
  // source position is ready. Never let old (or new) look-ahead clicks sound
  // until the seek settles.
  if (elements.audioPlayer.seeking) {
    resetMetronomeSchedule();
    return;
  }

  // play may fire before data is ready, and waiting does not set paused.
  if (elements.audioPlayer.readyState < 3) {
    cancelPendingMetronomeTicks();
    return;
  }

  const context = ensureMetronomeContext();
  if (!context) {
    stopMetronome();
    return;
  }

  const tempoRate = Math.max(0.05, Number(state.audioPreview?.tempoRate) || 1);
  const mediaTime = (Number(elements.audioPlayer.currentTime) || 0) * tempoRate;
  const playbackRate = Math.max(0.05, Number(elements.audioPlayer.playbackRate || state.playbackRate) || 1) * tempoRate;
  const mediaLookahead = (METRONOME_LOOKAHEAD_SECONDS + METRONOME_INTERVAL_MS / 1000) * playbackRate;
  const ticks = collectMetronomeTicks(mediaTime - 0.02, mediaTime + mediaLookahead);

  ticks.forEach((tick) => {
    if (metronomeScheduledTicks.has(tick.time)) {
      return;
    }
    const secondsUntilTick = (tick.time - mediaTime) / playbackRate;
    if (secondsUntilTick < -0.04) {
      return;
    }
    const startTime = context.currentTime + Math.max(0, secondsUntilTick);
    const oscillator = playMetronomeClick(context, startTime, tick.accented);
    metronomeScheduledTicks.set(tick.time, { startTime, oscillator });
  });

  const pruneBefore = mediaTime - metronomeSecondsPerBeat() * metronomeBeatsPerBar();
  metronomeScheduledTicks.forEach((tick, time) => {
    if (time < pruneBefore) {
      metronomeScheduledTicks.delete(time);
    }
  });
}

function metronomeBarStart(bar) {
  const value = bar?.start;
  // Accept legacy nonempty numeric strings, but never coerce blank text,
  // booleans or null to an apparent downbeat at source time zero.
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return NaN;
  const time = Number(value);
  return Number.isFinite(time) && time >= 0 ? time : NaN;
}

function collectMetronomeTicks(startTime, endTime) {
  const secondsPerBeat = metronomeSecondsPerBeat();
  const beatsPerBar = metronomeBeatsPerBar();
  const bars = Array.isArray(state.chart?.bars) ? state.chart.bars : [];
  const barOnly = state.metronomeRate === "bar";
  const mediaEnd = Number(elements.audioPlayer?.duration) * (Number(state.audioPreview?.tempoRate) || 1);
  const chartEnd = Number(state.chart?.duration);
  const duration = Math.min(...[chartEnd, mediaEnd].filter(time => Number.isFinite(time) && time > 0), Infinity);
  if (barOnly && bars.length) {
    return bars.filter(bar => !bar.pickup_beats).map(metronomeBarStart)
      .filter(time => Number.isFinite(time) && time >= 0 && time >= startTime && time <= endTime && time < duration)
      .map(time => ({ time, accented: true, key: `bar-start:${time}` }));
  }
  const measured = [...new Set((state.chart?.beat_times || []).filter(Number.isFinite))].sort((a,b)=>a-b);
  if (measured.length) {
    return measured.filter((time, index) => (!barOnly || index % beatsPerBar === 0)
      && time>=0 && time>=startTime && time<=endTime && time<duration).map(time=>({
      time,
      accented: barOnly || bars.some(bar=>!bar.pickup_beats && Math.abs(metronomeBarStart(bar)-time)<.001),
      key: `beat:${time.toFixed(3)}`
    }));
  }
  if (!bars.length) {
    const ticks = collectGridMetronomeTicks(startTime, endTime, secondsPerBeat, beatsPerBar);
    return ticks.filter(tick => tick.time < duration && (!barOnly || tick.accented));
  }

  const ticks = [];
  bars.forEach((bar, barIndex) => {
    const barStart = metronomeBarStart(bar);
    if (!Number.isFinite(barStart)) {
      return;
    }
    const meterBeats = metronomeBeatsPerBar(bar);
    const pickup = Number(bar.pickup_beats);
    const count = Number.isInteger(pickup) && pickup > 0 ? Math.min(pickup, meterBeats) : meterBeats;
    const nextBarStart = metronomeBarStart(bars[barIndex + 1]);
    // Empty measured grids use the same saved-bar subdivisions as the
    // timeline. Fit bounded measures without inventing extra beats; the
    // last measure uses the source tempo and is clipped to the source end.
    const bounded = Number.isFinite(nextBarStart) && nextBarStart > barStart;
    const barEnd = bounded ? nextBarStart : barStart + secondsPerBeat * count;
    const period = bounded ? (barEnd - barStart) / count : secondsPerBeat;
    if (barEnd < startTime || barStart > endTime) {
      return;
    }
    for (let beat = 0; beat < count; beat += 1) {
      const time = barStart + beat * period;
      if (time >= startTime && time <= endTime && time < barEnd - 0.015 && time < duration) {
        ticks.push({
          time,
          accented: beat === 0 && !bar.pickup_beats,
          key: `bar:${barIndex}:${beat}:${time.toFixed(3)}`
        });
      }
    }
  });
  return ticks;
}

function collectGridMetronomeTicks(startTime, endTime, secondsPerBeat, beatsPerBar) {
  const ticks = [];
  const firstBeat = Math.max(0, Math.floor(startTime / secondsPerBeat));
  const lastBeat = Math.ceil(endTime / secondsPerBeat);
  for (let beat = firstBeat; beat <= lastBeat; beat += 1) {
    const time = beat * secondsPerBeat;
    if (time >= startTime && time <= endTime) {
      ticks.push({
        time,
        accented: beat % beatsPerBar === 0,
        key: `grid:${beat}:${time.toFixed(3)}`
      });
    }
  }
  return ticks;
}

function playMetronomeClick(context, startTime, accented) {
  if (!context?.createOscillator || !Number.isFinite(startTime)) {
    setStatus("Metronome click could not be scheduled");
    return;
  }

  const volume = Math.max(0, Math.min(1, Number(state.metronomeVolume) || 0));
  if (volume <= 0) {
    return;
  }

  const oscillator = context.createOscillator();
  const gain = context.createGain();
  const duration = accented ? 0.055 : 0.04;
  const peak = volume * (accented ? 0.42 : 0.28);

  oscillator.type = "square";
  oscillator.frequency.setValueAtTime(accented ? 1760 : 1174.66, startTime);
  gain.gain.setValueAtTime(0.0001, startTime);
  gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, peak), startTime + 0.002);
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + duration);

  oscillator.connect(gain);
  gain.connect(context.destination);
  oscillator.start(startTime);
  oscillator.stop(startTime + duration + 0.02);
  return oscillator;
}
