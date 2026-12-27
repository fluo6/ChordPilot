function isTypingTarget(target) {
  const tag = target?.tagName?.toLowerCase();
  return Boolean(tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable);
}

function isSpaceTypingTarget(target) {
  const tag = target?.tagName?.toLowerCase();
  if (tag === "textarea" || target?.isContentEditable) {
    return true;
  }
  // Preserve transport Space after a pointer click, but allow deliberate
  // keyboard focus to activate a native control through its standard keys.
  const keyboardFocus = target?.matches?.(":focus-visible");
  if (["button", "select", "summary"].includes(tag) && keyboardFocus) return true;
  if (tag !== "input") {
    return false;
  }
  const type = String(target.type || "text").toLowerCase();
  if (keyboardFocus && ["button", "submit", "reset", "file"].includes(type)) return true;
  return ["text", "search", "email", "url", "tel", "password", "checkbox", "radio"].includes(type);
}

let masterPlayToggleRequest = 0;
function togglePlayback() {
  const player = elements.audioPlayer;
  if (!player.src) return;
  const request = ++masterPlayToggleRequest;
  if (player.paused) {
    const source = player.src;
    const current = typeof captureProjectScope === "function" ? captureProjectScope() : () => true;
    player.play().catch(error => {
      // pause()/load() may reject a pending native media promise. Do not
      // attach errors from that cancelled attempt to the new project.
      if (error?.name !== "AbortError" && request === masterPlayToggleRequest &&
          current() && elements.audioPlayer === player && player.src === source) setStatus(error.message);
    });
  } else {
    player.pause();
  }
}

function seekRelative(seconds) {
  const offline = state.unlinkedSourceTime != null;
  if (!offline && !elements.audioPlayer.src) return;
  const rate = Number(state.audioPreview?.tempoRate) || 1;
  const mediaDuration = Number(elements.audioPlayer.duration);
  const end = !offline && Number.isFinite(mediaDuration) ? mediaDuration * rate : getChartDuration();
  if (!Number.isFinite(end) || end <= 0) return;
  const next = Math.max(0, Math.min(end, timelineSourceCursor() + seconds));
  if (offline) {
    state.unlinkedSourceTime = next;
  } else {
    elements.audioPlayer.currentTime = next / rate;
    syncStemTimes({ isSeek: true });
  }
  updateActiveBarFromPlayback();
  updatePlayhead();
}

function selectRelativeBar(offset) {
  if (!hasChart()) {
    return;
  }
  const base = state.selectedIndex >= 0 ? state.selectedIndex : state.activeIndex;
  const next = Math.max(0, Math.min(state.chart.bars.length - 1, base + offset));
  selectBar(next, true);
}

function canEditChartFromKeyboard() {
  return state.currentView === "song" && ["analysis", "arrange", "table"].includes(state.editorPanel)
    && !(state.editorPanel === "table" && typeof compactWorkspace !== "undefined" && compactWorkspace.mode === "read");
}

function handleKeyboardShortcut(event) {
  // Modified keys belong to the OS/browser (Ctrl+A/S/D, etc.), not chart edits.
  if (event.target?.closest?.("dialog[open]") || (typeof document !== "undefined" && document.querySelector?.("dialog[open]"))) return;
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || (typeof state !== "undefined" && state.loadingCount > 0)) return;
  if (typeof state !== "undefined" && event.key.toLowerCase() === "escape" && state.study?.selectionAnchor !== null && state.study?.selectionAnchor !== undefined && !isTypingTarget(event.target)) {
    state.study.selectionAnchor = null; state.study.selectMode = false;
    if (typeof renderStudy === "function") renderStudy();
  }
  if (typeof state !== "undefined" && event.code === "Space" && state.currentView === "song" && state.editorPanel === "study" && !isSpaceTypingTarget(event.target)) {
    event.preventDefault();
    if (event.repeat) return;
    if (isStudyPlaying()) stopStudyPlayback(); else playStudySelection();
    return;
  }
  const key = event.key.toLowerCase();
  if (event.code === "Space") {
    if (isSpaceTypingTarget(event.target)) {
      return;
    }
    event.preventDefault();
    if (!event.repeat) togglePlayback();
    return;
  }

  if (isTypingTarget(event.target)) {
    return;
  }
  // Holding a key is useful for navigation, not for repeated destructive
  // edits or disruptive preview regeneration.
  if (event.repeat && canEditChartFromKeyboard() &&
      ["a", "d", "s", "delete", "backspace", "=", "+", "-", "_", "n"].includes(key)) {
    event.preventDefault();
    return;
  }

  if (key === "escape") {
    hideChordSuggestion();
  } else if (key === "arrowleft") {
    event.preventDefault();
    if (event.shiftKey) {
      selectRelativeBar(-1);
    } else {
      seekRelative(-5);
    }
  } else if (key === "arrowright") {
    event.preventDefault();
    if (event.shiftKey) {
      selectRelativeBar(1);
    } else {
      seekRelative(5);
    }
  } else if (key === "," || key === "<") {
    event.preventDefault();
    selectRelativeBar(-1);
  } else if (key === "." || key === ">") {
    event.preventDefault();
    selectRelativeBar(1);
  } else if ((key === "=" || key === "+") && canEditChartFromKeyboard()) {
    event.preventDefault();
    if (hasChart()) {
      changeKeyWithAudioPreview(() => changeChartKey(1));
    } else {
      setTimelineZoom(state.timelineZoom + 0.5);
    }
  } else if ((key === "-" || key === "_") && canEditChartFromKeyboard()) {
    event.preventDefault();
    if (hasChart()) {
      changeKeyWithAudioPreview(() => changeChartKey(-1));
    } else {
      setTimelineZoom(state.timelineZoom - 0.5);
    }
  } else if (key === "0" && !event.ctrlKey) {
    event.preventDefault();
    setTimelineZoom(1);
  } else if (key === "n" && canEditChartFromKeyboard() && hasChart()) {
    event.preventDefault();
    changeKeyWithAudioPreview(resetChartKeyToDetected);
  } else if (key === "a" && canEditChartFromKeyboard() && hasChart()) {
    event.preventDefault();
    addBar();
  } else if (key === "d" && canEditChartFromKeyboard() && hasChart() && state.selectedIndex >= 0) {
    event.preventDefault();
    duplicateBar();
  } else if (key === "s" && canEditChartFromKeyboard() && hasChart() && state.selectedIndex >= 0) {
    event.preventDefault();
    splitBar();
  } else if (key === "backspace" || key === "delete") {
    if (canEditChartFromKeyboard() && hasChart() && state.selectedIndex >= 0) {
      event.preventDefault();
      deleteBar();
    }
  }
}
