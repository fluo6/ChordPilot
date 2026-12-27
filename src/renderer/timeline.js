// Pointer selection is a transport action. Keep native button focus for
// keyboard activation, but let the global Space shortcut work after a mouse click.
function focusTimelineTransport(event) {
  if (event.detail > 0) elements.timelineViewport.focus({ preventScroll: true });
}

function renderTimeline({ stemsReady = false } = {}) {
  state.missingSoloControl = null;
  elements.chordLane.innerHTML = "";
  elements.lyricLane.innerHTML = "";
  elements.beatLane.innerHTML = "";
  elements.visualStemLanes.innerHTML = "";
  applyTimelineZoom();
  if (typeof renderPrototypeTimeline === "function") renderPrototypeTimeline();
  if (typeof syncWaveformViewControls === 'function') syncWaveformViewControls();

  if (!hasChart()) {
    elements.timelineSummary.textContent = "Analyze a song to show bars and chords.";
    elements.lyricLane.style.display = "none";
    updatePlayhead();
    return;
  }

  const stems = state.chart.stems?.ok && Array.isArray(state.chart.stems.stems) ? state.chart.stems.stems : [];
  const created = !stemsReady && typeof ensureStemPlayersForTimeline === "function"
    && ensureStemPlayersForTimeline(state.chart.stems);
  const extraStems = Array.isArray(state.chart.stems?.extra_stems) ? state.chart.stems.extra_stems : [];
  const extraCount = new Set(extraStems.filter(StemManifest.usable).map(stem => stem.name)).size;
  const extraLabel = extraCount ? ` (+${extraCount} extra)` : "";
  const stemText = stems.length ? ` - ${stems.length} stems${extraLabel}` : "";
  const lyricCount = lyricEntries().length;
  const lyricText = lyricCount ? ` - ${lyricCount} lyric lines` : "";
  elements.timelineSummary.textContent = `${state.chart.bars.length} bars - ${chartKeyText(state.chart) || "?"} - ${state.chart.tempo || "?"} BPM${stemText}${lyricText}`;
  buildLane(elements.chordLane, {
    name: "Chords",
    waveform: [],
    type: "chord"
  });
  elements.lyricLane.style.display = "";
  buildLane(elements.lyricLane, {
    name: "Lyrics",
    waveform: [],
    type: "lyrics"
  });
  buildBeatLane();

  const fullMixLane = document.createElement("div");
  fullMixLane.className = "timeline-lane waveform-lane";
  buildLane(fullMixLane, { name: "Full Mix", waveform: state.chart.waveform || [], type: "waveform" });
  elements.visualStemLanes.appendChild(fullMixLane);

  const descriptions = typeof StemManifest === "undefined" ? [] : StemManifest.withStemManifest(state.chart.stems)?.manifest?.lanes || [];
  const laneMetadata = new Map(descriptions.map(lane => [lane.id, lane]));
  const rows = StemManifest.preferredRows([...stems, ...extraStems]);
  // Saved manifests can outlive a deleted media row. Keep Clear solo reachable.
  if (state.soloStem && !rows.some(row => row.name === state.soloStem)) {
    rows.push({ name: state.soloStem, exists: false });
  }
  if (typeof missingRestrictedMixLanes === "function") {
    for (const name of missingRestrictedMixLanes()) if (!rows.some(row=>row.name===name)) rows.push({name,exists:false});
  }
  rows.forEach((stem) => {
    const lane = document.createElement("div");
    lane.className = "timeline-lane waveform-lane";
    const meta = laneMetadata.get(stem.name);
    const displayName = stemLaneLabel(stem.name, extraStems.length > 0, meta?.role, meta?.model) + (StemManifest.usable(stem) ? "" : " (unavailable)");
    buildLane(lane, { name: stem.name, displayName, waveform: stem.waveform || [], type: "waveform" });
    elements.visualStemLanes.appendChild(lane);
  });

  updateTimelineSelection();
  updatePlayhead();
  if (created) applyStemMix();
  else if (!stemsReady) {
    for (const player of state.stemPlayers) updateStemControlState(player, state.soloStem);
  }
}

function chordEventRegionLayout(index) {
  const bar = state.chart?.bars?.[index];
  if (!bar) return [];
  const events = chordEventsForBar(index);
  return events.map((chordEvent, eventIndex) => ({
    eventIndex,
    chordEvent,
    left: percentAt(chordEvent.start),
    width: Math.max(0.1, percentAt(chordEvent.end) - percentAt(chordEvent.start))
  }));
}

function buildLane(lane, options) {
  lane.innerHTML = "";
  lane.style.setProperty("--timeline-body-width", `${timelineBodyWidth()}px`);
  const label = document.createElement("div");
  label.className = "lane-label";
  const labelName = document.createElement("span");
  labelName.className = "lane-name";
  const displayName = options.displayName || options.name;
  labelName.textContent = displayName;
  if (displayName !== options.name) labelName.title = displayName;
  label.appendChild(labelName);

  const player = state.stemPlayers.find((item) => item.stem.name === options.name);
  const exportSource = audioExportSourceForLane(options.name, player);
  const missingSolo = !player && state.soloStem === options.name;
  const missingMix = !player && typeof missingRestrictedMixLanes === "function" && missingRestrictedMixLanes().includes(options.name);
  if (player || exportSource || missingSolo || missingMix) {
    const controls = document.createElement("div");
    controls.className = "lane-controls";

    if (player) {
      const soloBtn = document.createElement("button");
      soloBtn.type = "button";
      soloBtn.textContent = "S";
      soloBtn.title = `Solo ${displayName}`;
      soloBtn.setAttribute("aria-label", soloBtn.title);
      soloBtn.setAttribute("aria-pressed", String(state.soloStem === options.name));
      soloBtn.addEventListener("click", (event) => {
        // Mouse activation should return Space to the transport, while
        // keyboard activation keeps the native button focus.
        if (event.detail > 0) soloBtn.blur();
        enableStemMixPlayback();
        state.soloStem = state.soloStem === options.name ? null : options.name;
        if (state.stemMixMemory) state.stemMixMemory.previewOmittedSolo = false;
        applyStemMix();
      });

      player.soloBtn = soloBtn;
      player.muteBtn = null;
      controls.appendChild(soloBtn);
      if (player.lane?.mode === "solo") {
        soloBtn.textContent = "Solo only";
        soloBtn.className = "lane-audition";
        soloBtn.title = "Audition this lane with Solo. It is never added to the mix.";
        soloBtn.setAttribute("aria-label", `Solo ${displayName} (audition only)`);
      } else {
        const muteBtn = document.createElement("button");
        muteBtn.type = "button";
        muteBtn.textContent = "M";
        muteBtn.title = `Mute ${displayName}`;
        muteBtn.setAttribute("aria-label", muteBtn.title);
        muteBtn.setAttribute("aria-pressed", String(Boolean(player.muted)));
        muteBtn.setAttribute("aria-description", "Mute in the mix; Solo auditions this lane regardless of its mix mute.");
        muteBtn.addEventListener("click", (event) => {
          if (event.detail > 0) muteBtn.blur();
          enableStemMixPlayback();
          player.muted = !player.muted;
          applyStemMix();
        });
        player.muteBtn = muteBtn;
        controls.appendChild(muteBtn);
      }
      controls.appendChild(createStemVolumeInput(player));
    }

    if (missingSolo) {
      const clear = document.createElement("button");
      clear.type = "button";
      clear.textContent = "Clear solo";
      clear.className = "lane-clear-solo";
      clear.setAttribute("aria-label", "Clear solo");
      clear.title = `Clear unavailable ${displayName} audition`;
      clear.classList.toggle("active-control", true);
      clear.addEventListener("click", (event) => {
        if (event.detail > 0) clear.blur();
        if (state.soloStem === options.name) {
          state.soloStem = null;
          if (state.stemMixMemory) state.stemMixMemory.soloStem = null;
          applyStemMix();
        }
        clear.hidden = true;
      });
      state.missingSoloControl = { name: options.name, button: clear };
      controls.appendChild(clear);
    }

    if (missingMix) {
      const clear=document.createElement("button");
      clear.type="button";clear.className="lane-clear-solo";clear.textContent="Reset mix";
      clear.title=`Clear the saved mute or gain for unavailable ${displayName}`;
      clear.setAttribute("aria-label",`Reset unavailable ${displayName} mix`);
      clear.addEventListener("click",()=>{if(clearMissingMixRestriction(options.name))clear.hidden=true;});
      controls.appendChild(clear);
    }

    if (exportSource) {
      const exportBtn = document.createElement("button");
      exportBtn.type = "button";
      exportBtn.className = "lane-export";
      exportBtn.textContent = "Export";
      exportBtn.title = `Export ${options.name} as WAV, MP3, FLAC, or M4A`;
      exportBtn.addEventListener("click", () => {
        // A queued click can outlive the DOM row that showed the take.
        const live=state.stemPlayers.find(item=>item.stem?.name===options.name);
        const current=audioExportSourceForLane(options.name,live);
        if(!current||current.path!==exportSource.path||current.expectedTrackHash!==exportSource.expectedTrackHash||
            current.expectedSourceHash!==exportSource.expectedSourceHash){
          setStatus("The selected audio take changed. Export from the current lane.");return;
        }
        exportAudioTrack(exportSource);
      });
      controls.appendChild(exportBtn);
    }
    label.appendChild(controls);
  }
  lane.appendChild(label);

  const body = document.createElement("div");
  body.className = "lane-body";
  if (options.type === "chord") {
    body.addEventListener("pointermove", (event) => updateChordBoundaryDrag(event, body));
    body.addEventListener("pointerup", (event) => finishChordBoundaryDrag(event, body));
    body.addEventListener("pointercancel", (event) => cancelChordBoundaryDrag(event, body));
    body.addEventListener("lostpointercapture", (event) => cancelChordBoundaryDrag(event, body));
  }
  if (options.type === "waveform") {
    body.addEventListener("click", (event) => handleStudyRangeClick(event, body, getChartDuration(), true), true);
  }
  const canvas = document.createElement("canvas");
  canvas.className = "lane-waveform";
  canvas.width = Math.max(1200, timelineBodyWidth());
  canvas.height = options.type === "chord" ? 34 : options.type === "lyrics" ? 40 : 64;
  drawWaveform(canvas, options.waveform || [], options.type);
  body.appendChild(canvas);

  state.chart.bars.forEach((bar, index) => {
    const left = percentAt(bar.start);
    const marker = document.createElement("button");
    marker.type = "button";
    marker.className = "bar-marker";
    marker.dataset.index = String(index);
    marker.style.left = `${left}%`;
    const displayChord = barChordText(bar);
    marker.title = `Bar ${bar.number}: ${displayChord}`;
    marker.addEventListener("click", event => { selectBar(index, true); focusTimelineTransport(event); });
    body.appendChild(marker);

    if (options.type === "chord") {
      const events = chordEventsForBar(index);
      chordEventRegionLayout(index).forEach(({ chordEvent, eventIndex, left: eventLeft, width: widthPercent }) => {
        const region = document.createElement("button");
        region.type = "button";
        region.className = "chord-region chord-event-region";
        region.dataset.index = String(index);
        region.dataset.eventIndex = String(eventIndex);
        region.style.left = `${eventLeft}%`;
        region.style.width = `${widthPercent}%`;
        region.textContent = barRegionLabel({ chord: chordEvent.chord }, index, widthPercent);
        region.classList.toggle("compact", widthPercent / 100 * timelineBodyWidth() < 76);
        region.classList.toggle("unlabeled", !region.textContent);
        region.classList.toggle("selected", index === state.selectedIndex && eventIndex === state.selectedChordEventIndex);
        region.classList.toggle("active", index === state.activeIndex && eventIndex === state.activeChordEventIndex);
        region.title = `Bar ${displayedBarNumber(bar, index)}: ${chordEvent.chord} - ${formatSeconds(chordEvent.start)}–${formatSeconds(chordEvent.end)}s - match score ${formatChordScore(chordEvent.chord_confidence ?? chordEvent.confidence)}`;
        if (eventIndex < events.length - 1) {
          const boundary = document.createElement("span");
          boundary.className = "chord-event-boundary";
          boundary.dataset.barIndex = String(index);
          boundary.dataset.eventIndex = String(eventIndex);
          boundary.style.left = `${percentAt(chordEvent.end)}%`;
          boundary.tabIndex = 0;
          boundary.setAttribute("role", "slider");
          boundary.setAttribute("aria-label", `Adjust boundary after ${chordEvent.chord}`);
          const limits = chordBoundaryLimits(chordEvent, events[eventIndex + 1]);
          boundary.setAttribute("aria-valuemin", String(limits?.min ?? chordEvent.end));
          boundary.setAttribute("aria-valuemax", String(limits?.max ?? chordEvent.end));
          boundary.setAttribute("aria-valuenow", String(chordEvent.end));
          boundary.addEventListener("pointerdown", (event) => startChordBoundaryDrag(event, index, eventIndex, body));
          boundary.addEventListener("click", (event) => { event.preventDefault(); event.stopPropagation(); });
          boundary.addEventListener("keydown", (event) => handleChordBoundaryKeydown(event, index, eventIndex));
          // Keep the handle outside the clipped chord label, especially on short events.
          body.appendChild(boundary);
        }
        region.addEventListener("click", (event) => {
          event.stopPropagation();
          selectBar(index, true, eventIndex);
          showChordSuggestion(index, region);
          focusTimelineTransport(event);
        });
        body.appendChild(region);
      });
    }
  });

  if (options.type === "lyrics") {
    const entries = lyricEntries();
    if (entries.length) {
      entries.forEach((line) => {
        const start = Number(line.start) || 0;
        const end = Math.max(start + 0.2, Number(line.end) || start + secondsPerBar());
        const region = document.createElement("button");
        region.type = "button";
        region.className = "lyric-region";
        region.style.left = `${percentAt(start)}%`;
        region.style.width = `${Math.max(2, percentAt(end) - percentAt(start))}%`;
        region.textContent = line.text;
        region.title = `${formatSeconds(start)}s - ${formatSeconds(end)}s${Number.isFinite(Number(line.confidence)) ? ` - ${formatConfidence(line.confidence)}` : ""}`;
        region.addEventListener("click", () => {
          if (state.unlinkedSourceTime != null) state.unlinkedSourceTime = Math.max(0, start);
          else elements.audioPlayer.currentTime = Math.max(0, start / (Number(state.audioPreview?.tempoRate) || 1));
          const barIndex = findActiveBarIndex(start);
          if (barIndex >= 0) {
            state.selectedIndex = barIndex;
          }
          syncStemTimes({ isSeek: true });
          updateActiveBarFromPlayback();
          updatePlayhead();
          updateRowState({ scroll: true });
        });
        body.appendChild(region);
      });
    } else {
      state.chart.bars.forEach((bar, index) => {
        const start = Number(bar.start) || 0;
        const end = barEndTime(index) || start + secondsPerBar();
        const region = document.createElement("button");
        region.type = "button";
        region.className = "lyric-region empty";
        region.dataset.index = String(index);
        region.style.left = `${percentAt(start)}%`;
        region.style.width = `${Math.max(2, percentAt(end) - percentAt(start))}%`;
        region.textContent = "Add lyrics";
        region.title = `Add lyrics for bar ${displayedBarNumber(bar, index)}`;
        region.addEventListener("click", () => {
          selectBar(index, true);
          elements.detailLyricsInput.focus();
        });
        body.appendChild(region);
      });
    }
  }

  lane.appendChild(body);
  if (options.type === 'waveform' && typeof initializeWaveformLane === 'function') initializeWaveformLane(lane, options);
}

function startChordBoundaryDrag(event, barIndex, eventIndex, body) {
  event.preventDefault(); event.stopPropagation();
  (event.currentTarget || event.target)?.focus?.();
  const rect = body.getBoundingClientRect();
  if (!rect.width) return;
  const bar = state.chart?.bars?.[barIndex];
  const originalEvents = bar?.chord_events;
  const boundary = Number(originalEvents?.[eventIndex]?.end);
  if (!Number.isFinite(boundary)) return;
  state.chordBoundaryDrag = {
    barIndex, eventIndex, body, pointerStart: event.clientX, width: rect.width, pointerId: event.pointerId,
    chart: state.chart, audio: state.audio, view: state.currentView, editorPanel: state.editorPanel,
    bar, events: originalEvents, originalEvents, boundary
  };
  body.setPointerCapture?.(event.pointerId);
}

function chordBoundaryDragOwnsEvents(drag) {
  return Boolean(drag && state.chart === drag.chart && state.audio === drag.audio
    && state.chart?.bars?.[drag.barIndex] === drag.bar && drag.bar?.chord_events === drag.events);
}

function chordBoundaryDragIsCurrent(drag) {
  return chordBoundaryDragOwnsEvents(drag) && state.currentView === drag.view && state.editorPanel === drag.editorPanel;
}

function rollbackChordBoundaryDrag(drag) {
  const current = chordBoundaryDragOwnsEvents(drag);
  state.chordBoundaryDrag = null;
  if (!current || drag.events === drag.originalEvents) return false;
  drag.bar.chord_events = drag.originalEvents;
  syncBarChordSummary(drag.bar);
  return true;
}

function updateChordBoundaryDrag(event, body) {
  const drag = state.chordBoundaryDrag;
  if (!drag || drag.body !== body || drag.pointerId !== event.pointerId) return;
  if (!chordBoundaryDragIsCurrent(drag)) {
    if (rollbackChordBoundaryDrag(drag)) renderBars();
    return;
  }
  event.preventDefault();
  const bar = state.chart?.bars?.[drag.barIndex];
  if (!bar) return;
  const time = drag.boundary + (event.clientX - drag.pointerStart) / drag.width * getChartDuration();
  const next = moveChordBoundary(drag.originalEvents, drag.eventIndex, time);
  if (next === bar.chord_events) return;
  bar.chord_events = next;
  drag.events = next;
  syncBarChordSummary(bar);
  const events = chordEventsForBar(drag.barIndex);
  [...body.querySelectorAll(".chord-event-region")].forEach((region) => {
    if (Number(region.dataset.index) !== drag.barIndex) return;
    const eventIndex = Number(region.dataset.eventIndex);
    const item = events[eventIndex];
    if (item) {
      region.style.left = `${percentAt(item.start)}%`;
      region.style.width = `${Math.max(.1, percentAt(item.end) - percentAt(item.start))}%`;
    }
  });
  [...body.querySelectorAll(".chord-event-boundary")].forEach((handle) => {
    if (Number(handle.dataset.barIndex) !== drag.barIndex) return;
    const item = events[Number(handle.dataset.eventIndex)];
    if (item) handle.style.left = `${percentAt(item.end)}%`;
  });
}

function finishChordBoundaryDrag(event, body) {
  const drag = state.chordBoundaryDrag;
  if (!drag || drag.body !== body || drag.pointerId !== event.pointerId) return;
  if (!chordBoundaryDragIsCurrent(drag)) {
    if (rollbackChordBoundaryDrag(drag)) renderBars();
    return;
  }
  event.preventDefault(); event.stopPropagation();
  const { barIndex, eventIndex } = drag;
  if (drag.events !== drag.originalEvents && typeof captureDetectedChords === "function") {
    drag.bar.chord_events = drag.originalEvents;
    captureDetectedChords(drag.bar, barEndTime(barIndex), Number(state.chart.key_offset) || 0);
    drag.bar.chord_events = drag.events;
  }
  state.chordBoundaryDrag = null;
  renderBars();
  focusChordBoundaryHandle(barIndex, eventIndex);
}

function handleChordBoundaryKeydown(event, barIndex, eventIndex) {
  if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return false;
  event.preventDefault();
  event.stopPropagation();
  const source = state.chart?.bars?.[barIndex];
  const events = source?.chord_events;
  if (!Array.isArray(events) || !events[eventIndex] || !events[eventIndex + 1]) return false;
  const delta = event.key === "ArrowRight" ? .05 : -.05;
  const next = moveChordBoundary(events, eventIndex, Number(events[eventIndex].end) + delta);
  if (next === events) return true;
  if (typeof captureDetectedChords === "function") captureDetectedChords(source, barEndTime(barIndex), Number(state.chart.key_offset) || 0);
  source.chord_events = next;
  syncBarChordSummary(source);
  renderBars();
  focusChordBoundaryHandle(barIndex, eventIndex);
  return true;
}

function focusChordBoundaryHandle(barIndex, eventIndex) {
  const selector = `.chord-event-boundary[data-bar-index="${barIndex}"][data-event-index="${eventIndex}"]`;
  document.querySelector(selector)?.focus?.();
}

function cancelChordBoundaryDrag(event, body) {
  const drag = state.chordBoundaryDrag;
  if (!drag || drag.body !== body || (event.pointerId !== undefined && drag.pointerId !== event.pointerId)) return;
  if (rollbackChordBoundaryDrag(drag)) renderBars();
}

function cancelActiveChordBoundaryDrag() {
  if (rollbackChordBoundaryDrag(state.chordBoundaryDrag)) renderBars();
}

function barRegionLabel(bar, index, widthPercent) {
  const widthPixels = (widthPercent / 100) * timelineBodyWidth();
  return widthPixels >= 34 ? barChordText(bar) : "";
}

function barLabelInterval() {
  const bars = Math.max(1, state.chart?.bars?.length || 1);
  const averageBarPixels = timelineBodyWidth() / bars;
  if (averageBarPixels >= 34) {
    return 1;
  }
  return Math.max(2, Math.ceil(58 / Math.max(8, averageBarPixels)));
}

function audioExportSourceForLane(name, player) {
  if (player?.stem?.path) {
    return {
      path: player.stem.path,
      ...(player.stem.content_sha256 ? {expectedTrackHash:player.stem.content_sha256} : {}),
      label: `${state.chart?.title || state.audio?.name || "ChordPilot"} - ${player.stem.name}`
    };
  }
  if (name === "Full Mix") {
    const source = state.audioPreview?.path ? {
      path: state.audioPreview.path,
      ...(state.audioPreview.content_sha256 ? {expectedTrackHash:state.audioPreview.content_sha256} : {}),
      label: `${state.chart?.title || state.audio?.name || "ChordPilot"} - preview mix`
    } : state.audio?.exists === false ? null : {
      path: state.audio?.path,
      ...(state.audio?.content_sha256?{expectedSourceHash:state.audio.content_sha256}:{}),
      label: `${state.chart?.title || state.audio?.name || "ChordPilot"} - full mix`
    };
    return source?.path ? source : null;
  }
  return null;
}

function buildBeatLane() {
  elements.beatLane.innerHTML = "";
  elements.beatLane.style.setProperty("--timeline-body-width", `${timelineBodyWidth()}px`);

  const label = document.createElement("div");
  label.className = "lane-label beat-label";
  const labelName = document.createElement("span");
  labelName.className = "lane-name";
  labelName.textContent = "Beats";
  const labelHint = document.createElement("span");
  labelHint.className = "lane-hint";
  labelHint.textContent = "bar + pulse";
  label.append(labelName, labelHint);
  elements.beatLane.appendChild(label);

  const body = document.createElement("div");
  body.className = "lane-body beat-body";

  const beats = beatTimes();
  const downbeats = new Set(state.chart.bars.filter(bar=>!bar.pickup_beats).map(bar=>Number(bar.start).toFixed(3)));
  beats.forEach((time, index) => {
    const downbeat = downbeats.has(Number(time).toFixed(3));
    const marker = document.createElement("button");
    marker.type = "button";
    marker.className = downbeat ? "beat-marker downbeat" : "beat-marker";
    marker.dataset.index = String(index);
    marker.style.left = `${percentAt(time)}%`;
    marker.title = downbeat ? `Downbeat ${formatSeconds(time)}s` : `Beat ${formatSeconds(time)}s`;
    marker.addEventListener("click", () => {
      if (state.unlinkedSourceTime != null) state.unlinkedSourceTime = Math.max(0, time);
      else elements.audioPlayer.currentTime = Math.max(0, time / (Number(state.audioPreview?.tempoRate) || 1));
      syncStemTimes({ isSeek: true });
      updateActiveBarFromPlayback();
      updatePlayhead();
    });
    body.appendChild(marker);
  });

  state.chart.bars.forEach((bar, index) => {
    const left = percentAt(bar.start);
    const barTick = document.createElement("div");
    barTick.className = "beat-bar-number";
    barTick.style.left = `${left}%`;
    barTick.textContent = String(displayedBarNumber(bar, index));
    body.appendChild(barTick);
  });

  elements.beatLane.appendChild(body);
}

function updateTimelineSelection() {
  document.querySelectorAll(".bar-marker, .chord-region").forEach((element) => {
    const index = Number(element.dataset.index);
    const eventIndex = Number(element.dataset.eventIndex ?? 0);
    element.classList.toggle("selected", index === state.selectedIndex);
    element.classList.toggle("active", index === state.activeIndex);
    if (element.classList.contains("chord-event-region")) {
      element.classList.toggle("selected", index === state.selectedIndex && eventIndex === state.selectedChordEventIndex);
      element.classList.toggle("active", index === state.activeIndex && eventIndex === state.activeChordEventIndex);
    }
  });
}

function updatePlayhead() {
  const body = elements.timelineViewport.querySelector(".lane-body");
  if (!body) {
    elements.playhead.style.left = "80px";
    updateTimelineTransportInfo();
    return;
  }
  const duration = getChartDuration();
  const originalTime = state.unlinkedSourceTime ?? Number(elements.audioPlayer.currentTime || 0) * (Number(state.audioPreview?.tempoRate) || 1);
  const progress = Math.max(0, Math.min(1, originalTime / duration));
  const left = body.offsetLeft + (body.offsetWidth * progress);
  elements.playhead.style.left = `${left}px`;
  followPlayhead(left, body);
  updateBeatHighlight();
  updateTimelineTransportInfo();
}

function followPlayhead(left, body) {
  if (!state.followTimeCursor || elements.audioPlayer.paused) {
    return;
  }

  const viewport = elements.timelineViewport;
  const stickyLaneWidth = body.offsetLeft;
  const leftPadding = stickyLaneWidth + 24;
  const rightPadding = 72;
  const visibleLeft = viewport.scrollLeft + leftPadding;
  const visibleRight = viewport.scrollLeft + viewport.clientWidth - rightPadding;

  if (left >= visibleLeft && left <= visibleRight) {
    return;
  }

  const followWindow = Math.max(160, viewport.clientWidth - stickyLaneWidth - rightPadding);
  const target = left - stickyLaneWidth - (followWindow * 0.35);
  const maxScroll = Math.max(0, viewport.scrollWidth - viewport.clientWidth);
  viewport.scrollLeft = Math.max(0, Math.min(maxScroll, target));
}

function updateBeatHighlight() {
  const beats = beatTimes();
  if (!beats.length) {
    return;
  }
  const time = state.unlinkedSourceTime ?? Number(elements.audioPlayer.currentTime || 0) * (Number(state.audioPreview?.tempoRate) || 1);
  let active = 0;
  for (let index = 0; index < beats.length; index += 1) {
    if (time >= beats[index] - 0.04) {
      active = index;
    } else {
      break;
    }
  }
  document.querySelectorAll(".beat-marker").forEach((marker) => {
    marker.classList.toggle("active", Number(marker.dataset.index) === active);
  });
}
