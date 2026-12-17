"""Opt-in Chromium regression. Start npm run start:web, then run this script.

Requires Python Playwright and its Chromium (or set CHROMIUM_BIN). The
local-only CHORDPILOT_WEB_URL defaults to http://127.0.0.1:3000.
"""
import os
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

base = os.environ.get("CHORDPILOT_WEB_URL", "http://127.0.0.1:3000").rstrip("/")
if urlparse(base).hostname not in {"127.0.0.1", "localhost", "::1"}:
    raise ValueError("Run this test against a loopback ChordPilot server.")
chart = {
    "title": "Bass pickup cache control", "time_signature": "3/4", "key": "C",
    "tempo": 120, "duration": 3.5, "beat_times": [0, .5, 1, 1.5, 2, 2.5, 3],
    "bars": [
        {"number": 1, "start": 0, "pickup_beats": 3, "chord": "C",
         "bass_events": [{"start": 1, "end": 1.5, "midi": 36, "attack_start": 1, "confidence": .98}]},
        {"number": 2, "start": 1.5, "time_signature": "4/4", "chord": "C",
         "bass_events": [{"start": 1.5, "end": 2, "midi": 36, "attack_start": 1, "confidence": .98}]},
    ],
}

with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM_BIN") or None)
    page = browser.new_page(viewport={"width": 1500, "height": 1000})
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/*", lambda route: route.continue_() if route.request.url.startswith(base + "/") else route.abort())
    page.goto(base, wait_until="domcontentloaded")
    page.wait_for_function("typeof renderAlphaTabChartPreview === 'function'")
    result = page.evaluate("""async chart => {
      state.chart = chart;
      state.audio = {title: chart.title};
      state.chartRenderer = elements.chartRendererInput.value = 'bass';
      renderBars();
      openEditorPanel('table');
      renderMeta();
      destroyAlphaTabChart();
      const raw = JSON.stringify(chart.bars);
      const applied = [];
      const createScore = AlphaTabScore.createScore;
      AlphaTabScore.createScore = (...args) => {
        const result = createScore(...args), meter = result.score.masterBars[0];
        applied.push([meter.timeSignatureNumerator, meter.timeSignatureDenominator, meter.isAnacrusis]);
        return result;
      };
      const svg = () => elements.chartPreview.querySelector('.alpha-chart-engine svg');
      const firstReady = await renderAlphaTabChartPreview();
      const firstSvg = svg();
      elements.timeInput.value = '4/4';
      elements.timeInput.dispatchEvent(new Event('input', {bubbles: true}));
      const secondReady = await renderAlphaTabChartPreview();
      return {applied, firstReady, secondReady, replaced: !!firstSvg && !!svg() && firstSvg !== svg(),
        barsUnchanged: raw === JSON.stringify(chart.bars)};
    }""", chart)
    assert not errors, errors
    assert result["firstReady"] and result["secondReady"], result
    assert result["applied"] == [[3, 4, False], [4, 4, True]], result
    assert result["replaced"] and result["barsUnchanged"], result
    browser.close()

print("Bass Charts refreshed 3/4 to a 4/4 three-beat pickup without changing the bars.")
