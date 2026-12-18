"""Opt-in Chromium regression for the real spreadsheet PDF action.

Start npm run start:web, then run this with Python Playwright. CHROMIUM_BIN
may name Chromium, and CHORDPILOT_WEB_URL defaults to http://127.0.0.1:3000.
The desktop case exercises the renderer's cancellation/error branches with a
stubbed export bridge; it is not a native Electron or Excel test.
"""
import json
import os
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

base = os.environ.get("CHORDPILOT_WEB_URL", "http://127.0.0.1:3000").rstrip("/")
if urlparse(base).hostname not in {"127.0.0.1", "localhost", "::1"}:
    raise ValueError("Run this test against a loopback ChordPilot server.")

# The same dense content must fit as fewer complete measures, not clipped
# glyphs, split measures, or a permanently changed screen selection.
chords = ["Gbm7", "Db7b9", "Abm7", "Cbmaj7", "Ebm7", "Bbm7", "F7b13", "Gbmaj9"]
chart = {
    "title": "Spreadsheet print grouping control", "time_signature": "4/4",
    "key": "Gb", "tempo": 120, "duration": 32, "beat_times": [i / 2 for i in range(64)],
    "bars": [
        {"number": i + 1, "start": i * 2, "section": "Verse", "chord": chords[0],
         "chord_events": [
             {"start": i * 2 + j / 4, "end": i * 2 + (j + 1) / 4, "chord": chord}
             for j, chord in enumerate(chords)
         ]}
        for i in range(16)
    ],
}

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM_BIN") or None)
    page = browser.new_page(viewport={"width": 1450, "height": 1000})
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base + "/") else route.abort())
    page.goto(base, wait_until="domcontentloaded")
    page.wait_for_function("typeof prepareChartPrint === 'function'")
    result = page.evaluate("""async chart => {
      const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      state.chart = chart; state.selectedIndex = 0; state.activeIndex = 0;
      ensureChartKeyState(chart); renderMeta(); openEditorPanel('table');
      state.chartRenderer = elements.chartRendererInput.value = 'spreadsheet';
      state.spreadsheetChart = {barsPerLine: 8, beatsPerCell: .5, colours: false, roots:'letters', symbols:'text'};
      elements.simplifyChordsInput.checked = false;
      chartWorkspace.zoom = 125; chartWorkspace.detail = 'detailed';
      saveChartWorkspace(); renderChartPreview(); await document.fonts.ready; await frame();
      const capture = () => {
        const table = elements.chartPreview.querySelector('.spreadsheet-chart-table');
        let wraps = 0;
        const cells = [...table.querySelectorAll('.spreadsheet-measure')].map(td => {
          if (td.textContent) {
            const range = document.createRange();
            range.selectNodeContents(td);
            const rects = [...range.getClientRects()].filter(rect => rect.width > 0);
            if (new Set(rects.map(rect => Math.round(rect.top))).size > 1) wraps++;
          }
          return [td.dataset.index, td.textContent];
        });
        const rows = [...table.rows].map(row => new Set(
          [...row.querySelectorAll('.spreadsheet-measure')].map(td => td.dataset.index)
        ).size);
        return {
          grouping: Math.max(...rows), state: {...state.spreadsheetChart},
          zoom: elements.chartPreview.style.getPropertyValue('--chart-zoom'),
          detail: elements.editorView.dataset.chartDetail, width: table.offsetWidth,
          widthStyle: table.style.width, wraps, cells,
          controls: [elements.barsPerLineInput.value, elements.spreadsheetBeatsInput.value,
            elements.spreadsheetRootsInput.value, elements.spreadsheetSymbolsInput.value,
            elements.spreadsheetColoursInput.value],
          printing: chartWorkspace.printing, cached: localStorage.getItem('chordpilot.chartWorkspace'),
        };
      };
      const sourceBefore = JSON.stringify(state.chart.bars);
      const before = capture();
      const during = {}, after = {}, dialogs = [];
      window.print = () => { during.web = capture(); window.dispatchEvent(new Event('afterprint')); };
      await exportChart('pdf'); await frame();
      after.web = capture();
      window.chordPilot.isWebRuntime = false;
      window.chordPilot.exportChart = async () => { during.cancel = capture(); return null; };
      await exportChart('pdf'); await frame();
      after.cancel = capture();
      window.chordPilot.exportChart = async () => { during.failure = capture(); throw Error('simulated export error'); };
      window.showErrorDialog = (title, message) => dialogs.push([title, message]);
      await exportChart('pdf'); await frame();
      after.failure = capture();
      return {before, during, after, dialogs, barsUnchanged: sourceBefore === JSON.stringify(state.chart.bars)};
    }""", chart)
    assert not errors, errors
    assert result["barsUnchanged"]
    assert result["dialogs"] == [["Export Error", "simulated export error"]]
    before = result["before"]
    assert (before["grouping"], before["zoom"], before["detail"], before["wraps"]) == (8, "1.25", "detailed", 0)
    assert len(before["cells"]) == 16 * 8 and sum(bool(cell[1]) for cell in before["cells"]) >= 64
    for route, during in result["during"].items():
        assert 1 <= during["grouping"] < before["grouping"], (route, "print must use fewer whole bars", during["grouping"])
        assert during["width"] <= (420 - 24) * 96 / 25.4 + 1, (route, during["width"])
        assert during["zoom"] == "1" and during["printing"] and during["wraps"] == 0, route
        assert during["cells"] == before["cells"] and during["state"] == before["state"], route
        assert result["after"][route] == before, (route, "screen grouping, settings or content changed")
    assert set(result["during"]) == {"web", "cancel", "failure"}, result["during"].keys()
    browser.close()

print(json.dumps({route: {"print_grouping": row["grouping"], "print_width_px": row["width"],
                         "restored_screen_grouping": before["grouping"], "restored_zoom": before["zoom"],
                         "ordered_cells": len(before["cells"])}
                  for route, row in result["during"].items()}, indent=2))
