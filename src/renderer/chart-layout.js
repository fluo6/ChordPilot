// Layout preferences and playback follow share the existing chart/audio clock.
function chartBarsPerLine() {
  return Number(state.barsPerLine) === 2 ? 2 : 4;
}

function chartBeatAtTime(time, model) {
  const {anchors, beats} = model;
  if (time <= anchors[0]) return 0;
  if (time >= anchors.at(-1)) return beats;
  const i = anchors.findIndex((end, index) => index > 0 && time < end) - 1;
  return Math.round((i + (time - anchors[i]) / (anchors[i + 1] - anchors[i])) * 1e6) / 1e6;
}

function chordBeatLayout(bar, end, chart = {}, events = []) {
  const start = Number(bar.start);
  const {fullBeats,beatValue,beats}=notationMeter(bar,chart,[1,2,4,8,16,32,64]);
  const measured = [...new Set((chart.beat_times || []).filter(Number.isFinite))]
    .filter(time => time > start + .04 && time < end - .04).sort((a,b) => a-b);
  const coarse = compoundPulseAnchors(start, end, beats, beatValue, chart.beat_times);
  const anchors = coarse || (measured.length === beats - 1 ? [start, ...measured, end]
    : Array.from({length:beats+1}, (_,i) => start + (end-start)*i/beats));
  const model = {beats, anchors, labels:Array.from({length:beats}, (_,i) => fullBeats-beats+i+1), events:[]};
  if (!(end > start)) return model;
  model.events = events.flatMap((event, eventIndex) => {
    const offset = chartBeatAtTime(Math.max(start, event.start), model);
    const finish = chartBeatAtTime(Math.min(end, event.end), model);
    return finish > offset ? [{event, eventIndex, offset, duration:Math.round((finish-offset)*1e6)/1e6}] : [];
  });
  return model;
}

// A tiny first fragment can be a repeated label for a chord already sounding.
// This is visual only: never rewrite chord events or suppress anticipations.
function isShortChartCarry(event, previous, barStart) {
  if (!event || !previous || event.chord === 'N.C.' || previous.chord !== event.chord) return false;
  const span = event.end - event.start;
  return span > 0 && span < .035
    && Math.abs(event.start - barStart) < 1e-6
    && Math.abs(previous.end - event.start) < 1e-6
    && previous.start < previous.end;
}

const CHORD_LABEL_GAP = 6;

function chordLabelRowWidth(entries) {
  return entries.reduce((width, entry) => width + entry.width, 0)
    + Math.max(0, entries.length - 1) * CHORD_LABEL_GAP;
}

function packChordLabelRow(entries, trackWidth) {
  let minimum = 0;
  let remaining = chordLabelRowWidth(entries);
  return entries.map(({onset,width}) => {
    // Keep the beat position where possible. Reserve enough space for later
    // labels so shifting a long chord doesn't push the last one outside the bar.
    const left = Math.max(minimum, Math.min(onset, trackWidth - remaining));
    minimum = left + width + CHORD_LABEL_GAP;
    remaining -= width + CHORD_LABEL_GAP;
    return left;
  });
}

function chordLabelFitScale(entries, trackWidth) {
  const total = entries.reduce((sum, entry) => sum + entry.width, 0);
  if (!total) return 1;
  const available = trackWidth - Math.max(0, entries.length - 1) * CHORD_LABEL_GAP;
  return Math.max(.78, Math.min(1, available / total));
}

function fitChordBeatTracks(preview) {
  const sheet = preview.querySelector('.bandstand-chart, .ireal-chart, .measure-grid-chart');
  if (!sheet) return;
  const tracks = [...sheet.querySelectorAll('.chord-beat-track')];
  if (!tracks.length) return;
  const zoom = typeof chartWorkspaceZoom === 'function' ? chartWorkspaceZoom() : 1;
  sheet.style.minWidth = '';
  const baseWidth = sheet.getBoundingClientRect().width / zoom;
  if (!baseWidth) return;
  const ireal = sheet.classList.contains('bandstand-chart') || sheet.classList.contains('ireal-chart');
  const rows = tracks.map(track => {
    const entries = [...track.querySelectorAll('.chord-beat-event')].flatMap(event => {
      const label = event.querySelector('.chord-beat-symbol');
      if (!label) return [];
      label.style.position = 'absolute';
      label.style.width = 'max-content';
      label.style.fontSize = '';
      return [{event,label,width:label.getBoundingClientRect().width / zoom}];
    });
    const width = track.getBoundingClientRect().width / zoom;
    const scale = chordLabelFitScale(entries, width);
    if (scale < 1) entries.forEach(entry => {
      const normal = parseFloat(getComputedStyle(entry.label).fontSize);
      if (Number.isFinite(normal)) {
        entry.label.style.fontSize = `${Math.min(normal, Math.max(12, normal * scale))}px`;
        entry.width = entry.label.getBoundingClientRect().width / zoom;
      }
    });
    return {track,entries,width};
  });
  const deficit = Math.max(0, ...rows.map(row => chordLabelRowWidth(row.entries) - row.width));
  // Widen only for genuinely exceptional density after the bounded font-size
  // adjustment. Glyph proportions and equal bar widths remain intact.
  if (deficit > 0) sheet.style.minWidth = `${Math.ceil(baseWidth + deficit * chartBarsPerLine()) + 2}px`;
  rows.forEach(({track,entries}) => {
    const width = track.getBoundingClientRect().width / zoom;
    entries.forEach(entry => { entry.onset = parseFloat(entry.event.style.left) * width / 100; });
    const positions = packChordLabelRow(entries,width);
    entries.forEach(({event,label,onset},index) => {
      const shift = positions[index] - onset;
      label.style.left = `${shift}px`;
      label.style.top = '0px';
      event.classList.toggle('offset-label', Math.abs(shift) > .5);
      event.style.setProperty('--chord-label-bottom', `${ireal ? 28 : 22}px`);
    });
  });
}

let chartPlaybackNodes = new Map();
let chartPlaybackIndex = -1;
let chartSelectedIndex = -1;
let chartPlaybackTime = 0;
let chartFollowSuspendedUntil = 0;
let chartFollowSystem = null;

function suspendChartFollow() {
  if (!state.chartAutoFollow) return;
  chartFollowSuspendedUntil = performance.now() + 8000;
  chartFollowSystem = null;
  if (elements.chartResumeFollowBtn) elements.chartResumeFollowBtn.hidden = false;
}

function resumeChartFollow() {
  chartFollowSuspendedUntil = 0;
  chartFollowSystem = null;
  if (elements.chartResumeFollowBtn) elements.chartResumeFollowBtn.hidden = true;
  updateChartPlayback(chartPlaybackTime, chartPlaybackIndex);
}

function refreshChartFollow() {
  // Print changes the layout width. Keep its prepared score parts intact until afterprint.
  if (typeof chartWorkspace !== 'undefined' && chartWorkspace.printing) return;
  if(['drums','bass','melody','numbered'].includes(state.chartRenderer) && elements.chartPreview?.clientWidth>0) renderChartPreview();
  else if(['bandstand','ireal','grid','spreadsheet'].includes(state.chartRenderer) && elements.chartPreview?.clientWidth>0) finishChartLayout();
  chartFollowSystem=null;
  updateChartPlayback(chartPlaybackTime,chartPlaybackIndex);
}

function registerChartPlayback() {
  const preview = state.chartRenderer === 'table' ? elements.barsTable : elements.chartPreview;
  if (!preview) return;
  chartPlaybackNodes = new Map();
  preview.querySelectorAll('.bandstand-measure, .ireal-measure, .measure-cell, .alpha-chart-measure, .chordpro-measure, .spreadsheet-measure, .numbered-chart-measure, tbody tr').forEach(node => {
    const index = Number(node.dataset.index);
    if (!Number.isInteger(index)) return;
    if (!chartPlaybackNodes.has(index)) chartPlaybackNodes.set(index, []);
    chartPlaybackNodes.get(index).push(node);
  });
  chartPlaybackIndex = -1;
  chartSelectedIndex = -1;
  chartFollowSystem = null;
  const interactionHost=preview.closest?.('.bars-panel') || preview;
  if (!interactionHost._chartFollowEvents) {
    interactionHost._chartFollowEvents = true;
    interactionHost.addEventListener('wheel', suspendChartFollow, { passive: true });
    interactionHost.addEventListener('touchmove', suspendChartFollow, { passive: true });
    interactionHost.addEventListener('pointerdown', event => {
      // Dragging a scrollbar suspends follow; clicking a measure still seeks.
      const activePreview = state.chartRenderer === "table" ? elements.barsTable : elements.chartPreview;
      if (event.target === activePreview || event.target === interactionHost) suspendChartFollow();
    });
    interactionHost.addEventListener('keydown', event => {
      if (event.defaultPrevented) return;
      if (['PageUp','PageDown','Home','End','ArrowUp','ArrowDown',' '].includes(event.key)) suspendChartFollow();
    });
    window.addEventListener?.('resize',refreshChartFollow);
  }
  if (typeof ResizeObserver !== 'undefined' && !elements.chartPreview._chartResizeObserver) {
    let previousWidth = 0;
    elements.chartPreview._chartResizeObserver = new ResizeObserver(entries => {
      const width = Math.round(entries[0].contentRect.width);
      if (width <= 0) { previousWidth = 0; return; }
      if (width === previousWidth) return;
      previousWidth = width;
      requestAnimationFrame(refreshChartFollow);
    });
    elements.chartPreview._chartResizeObserver.observe(elements.chartPreview);
    document.fonts.ready.then(refreshChartFollow);
  }
  updateChartPlayback(state.unlinkedSourceTime ?? Number(elements.audioPlayer?.currentTime || 0) * (Number(state.audioPreview?.tempoRate) || 1), state.activeIndex);
}

function updateChartPlayback(time, index) {
  if (!elements.chartPreview) return;
  if(state.selectedIndex!==chartSelectedIndex) {
    for(const node of chartPlaybackNodes.get(chartSelectedIndex) || []) node.classList.toggle('selected',false);
    for(const node of chartPlaybackNodes.get(state.selectedIndex) || []) node.classList.toggle('selected',true);
    chartSelectedIndex=state.selectedIndex;
  }
  if (index !== chartPlaybackIndex) {
    for (const node of chartPlaybackNodes.get(chartPlaybackIndex) || []) {
      node.classList.toggle('active', false); node.removeAttribute('aria-current');
      node.querySelectorAll?.('.chord-beat-event.playing, .chord-beat-event.label-playing, .chordpro-event.playing').forEach(event => {
        event.classList.toggle('playing', false);
        if (event.dataset.chordLabelEnd != null) event.classList.toggle('label-playing', false);
      });
    }
    for (const node of chartPlaybackNodes.get(index) || []) {
      node.classList.toggle('active', true); node.setAttribute('aria-current', 'true');
    }
  }
  chartPlaybackIndex = index;
  chartPlaybackTime = time;
  const nodes = chartPlaybackNodes.get(index) || [];
  const start = Number(state.chart?.bars?.[index]?.start);
  const end = Number(state.chart?.bars?.[index+1]?.start ?? state.chart?.duration);
  const model = chordBeatLayout(state.chart?.bars?.[index] || {start:0}, end, state.chart || {});
  const progress = end > start ? chartBeatAtTime(time, model)/model.beats : 0;
  nodes.forEach(node => {
    node.style.setProperty('--playback-progress', `${progress*100}%`);
    node.querySelectorAll?.('.chord-beat-event, .chordpro-event').forEach(event => {
      const started = time >= Number(event.dataset.start);
      event.classList.toggle('playing', started && time < Number(event.dataset.end));
      if (event.dataset.chordLabelEnd != null) {
        event.classList.toggle('label-playing', started && time < Number(event.dataset.chordLabelEnd));
      }
    });
  });
  if(typeof updateAlphaTabChartPlayback==='function')updateAlphaTabChartPlayback(time,index);
  if (!state.chartAutoFollow || elements.audioPlayer?.paused || performance.now() < chartFollowSuspendedUntil) return;
  if (elements.chartResumeFollowBtn) elements.chartResumeFollowBtn.hidden = true;
  const node = nodes[0];
  const system = node?._alphaSystem || node?.closest('.alpha-chart-system, .bandstand-row, .ireal-row, .measure-grid-row, .chordpro-system, .spreadsheet-row, .numbered-chart-row') || node;
  if (!system || system === chartFollowSystem) return;
  const bounds = system.getBoundingClientRect();
  const host = state.chartRenderer === 'table' ? elements.barsTable : elements.chartPreview;
  const viewport = host.getBoundingClientRect();
  if(viewport.width===0 || viewport.height===0) return;
  let top = Math.max(0, viewport.top) + 30;
  let bottom = Math.min(window.innerHeight, viewport.bottom) - 45;
  for(let parent=host.parentElement;parent;parent=parent.parentElement) {
    if(typeof getComputedStyle !== 'function' || !/(auto|scroll|hidden)/.test(getComputedStyle(parent).overflowY)) continue;
    const clip=parent.getBoundingClientRect();top=Math.max(top,clip.top+24);bottom=Math.min(bottom,clip.bottom-30);
  }
  if (bounds.top < top || bounds.bottom > bottom) system.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
  chartFollowSystem = system;
}

function finishChartLayout(preview=elements.chartPreview,registerPlayback=true) {
  if (!preview) return;
  preview.style.setProperty('--bars-per-line', chartBarsPerLine());
  let width = 700;
  fitChordBeatTracks(preview);
  const sheet=preview.querySelector('.alpha-chart, .bandstand-chart, .ireal-chart, .measure-grid-chart, .chordpro-chart, .spreadsheet-chart, .numbered-chart');
  const spreadsheetTable = preview.querySelector('.spreadsheet-chart-table');
  if (spreadsheetTable?.style.width === 'min-content') {
    // Print uses the intrinsic table width, independent of the viewport.
    width = Math.max(width, spreadsheetTable.offsetWidth);
  } else if (sheet) width = Math.max(width, sheet.getBoundingClientRect().width);
  preview.style.setProperty('--chart-paper-width', `${width}px`);
  if(registerPlayback)registerChartPlayback();
}

// A printed form control shows only the text inside its scroll viewport.
// Mirror live values as wrapping text without changing the editor or chart.
function setTablePrintValues(printing) {
  if (!printing) {
    for (const cell of elements.barsBody.querySelectorAll("[data-print-value]")) delete cell.dataset.printValue;
    return;
  }
  if (state.chartRenderer !== "table") return;
  for (const cell of elements.barsBody.querySelectorAll("td")) {
    const fields = cell.querySelectorAll("input, textarea");
    if (fields.length) cell.dataset.printValue = Array.from(fields, field => field.value).filter(Boolean).join("\n");
  }
}

async function prepareChartPrint(stillCurrent = () => true) {
  if (!hasChart() || !stillCurrent()) return;
  if (state.chartRenderer !== 'table' && elements.chartPreview?.clientWidth === 0) {
    throw Error('Open the Charts panel before exporting a PDF.');
  }
  // A prompt to run transcription is not a score. Refuse to produce a
  // successful one-page placeholder PDF when its notation does not exist.
  if (['melody','numbered'].includes(state.chartRenderer) && !state.chart?.melody?.ok) {
    throw Error('Analyse Melody before exporting this score as PDF.');
  }
  if (state.chartRenderer === 'drums' && !state.chart?.drums?.ok) {
    throw Error('Analyse Drums before exporting this score as PDF.');
  }
  if (state.chartRenderer === 'numbered' && typeof numberedChartKey === 'function' && !numberedChartKey(state.chart)) {
    throw Error('Select a valid song key before exporting the numbered score.');
  }
  if(typeof setCompactChartPrinting==='function')setCompactChartPrinting(true);
  try {
    renderChartPreview();
    if (state.chartRenderer === 'numbered' && elements.chartPreview?.querySelector?.('.numbered-chart-error')) {
      throw Error('The numbered score could not be rendered for PDF export.');
    }
    const alphaWidth=typeof prepareAlphaTabPrint==='function'?await prepareAlphaTabPrint(stillCurrent):null;
    if (!stillCurrent()) return;
    await document.fonts.ready;
    if (!stillCurrent()) return;
    if (state.chartRenderer === 'spreadsheet') {
      // A3 landscape content width after the same 12 mm margins used below.
      fitSpreadsheetChartPrint(elements.chartPreview, Math.floor((420 - 24) * 96 / 25.4));
    }
    finishChartLayout();
    // Preserve glyph scale on unusually dense scores by widening the page.
    const preview = elements.chartPreview;
    if(Number.isFinite(alphaWidth))preview.style.setProperty('--chart-paper-width',`${alphaWidth}px`);
    // ChordPro is a text chart. Wrap the long lines at measure boundaries for
    // ordinary A4 paper instead of enlarging the printing surface indefinitely.
    if(state.chartRenderer==='chordpro')preview.style.setProperty('--chart-paper-width','700px');
    // The nine table columns need landscape paper, independent of the previous score.
    const width = state.chartRenderer === 'table' ? 1000
      : Math.max(700, parseFloat(preview.style.getPropertyValue('--chart-paper-width')) || 700);
    let style = document.getElementById('chartPageSize');
    if (!style) { style = document.createElement('style'); style.id = 'chartPageSize'; document.head.append(style); }
    const required=Math.ceil(width*25.4/96+24);
    const paper=required<=210 ? [210,297] : required<=297 ? [297,210] : required<=420 ? [420,297] : [required,297];
    const margins=Number.isFinite(alphaWidth)||['bandstand','ireal'].includes(state.chartRenderer)?'10mm 12mm':'12mm';
    style.textContent = `@page { size: ${paper[0]}mm ${paper[1]}mm; margin: ${margins}; background: white; }`;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  } catch (error) {
    if (stillCurrent() && typeof setCompactChartPrinting === 'function') setCompactChartPrinting(false);
    throw error;
  }
}
