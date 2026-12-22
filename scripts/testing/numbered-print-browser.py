"""Check actual Chromium pagination of an imported ChordPilot session.

Usage: CHROMIUM=/path/to/chromium python scripts/testing/numbered-print-browser.py \
  BASE_URL SESSION_JSON OUTPUT_DIR [--expect-no-orphan]
Requires Python Playwright and Poppler pdftotext.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

from playwright.sync_api import sync_playwright


def printed_bars(file):
    text = subprocess.check_output(['pdftotext', '-enc', 'UTF-8', '-layout', str(file), '-'], encoding='utf-8')
    return [[int(number) for number in re.findall(r'\bBar\s+(\d+)\b', sheet)]
            for sheet in text.split('\f')[:-1]]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('url')
    parser.add_argument('session', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--expect-no-orphan', action='store_true')
    parser.add_argument('--width', type=int, default=1440)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    sha = hashlib.sha256(args.session.read_bytes()).hexdigest()
    errors = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path=os.environ.get('CHROMIUM'), args=['--no-sandbox'])
        page = browser.new_page(viewport={'width': args.width, 'height': 900})
        page.on('pageerror', lambda error: errors.append(str(error)))
        page.goto(args.url)
        page.locator('#homeOpenSessionBtn').click()
        with page.expect_file_chooser() as chooser:
            page.locator('#webSessionImportButton').click()
        chooser.value.set_files(str(args.session.resolve()))
        page.wait_for_function('state.chart?.bars?.length > 0 && state.chart?.melody?.ok', timeout=90_000)
        musical_state = 'JSON.stringify([state.chart.bars, state.chart.melody.events])'
        before = page.evaluate(musical_state)
        page.locator('[data-editor-view="table"]').click()
        page.locator('button[data-chart-mode="edit"]').click()
        page.locator('#chartRendererInput').select_option('numbered')
        page.wait_for_selector('.numbered-chart-system')

        inspect = """() => ({
          bars: [...document.querySelectorAll('.numbered-chart-bar-number')].map(n=>n.textContent)
              .filter(x=>/^Bar \\d+$/.test(x)).map(x=>Number(x.slice(4))),
          systems: [...document.querySelectorAll('.numbered-chart-system')].map(n=>n.getAttribute('viewBox')),
          digit: getComputedStyle(document.querySelector('.numbered-chart-digit')).fontSize,
          rowMargin: getComputedStyle(document.querySelector('.numbered-chart-row')).marginBottom,
          paper: document.querySelector('#chartPageSize')?.textContent ?? null
        })"""
        screen = page.evaluate(inspect)
        page.evaluate('prepareChartPrint()')
        page.emulate_media(media='print')
        page.evaluate('document.fonts.ready')
        printing = page.evaluate(inspect)
        pdf = args.output/'numbered.pdf'
        page.pdf(path=str(pdf), prefer_css_page_size=True, print_background=True)
        page.emulate_media(media='screen')
        page.evaluate('setCompactChartPrinting(false)')
        assert before == page.evaluate(musical_state), 'Print changed chart or melody'
        browser.close()
    groups = printed_bars(pdf)
    result = dict(pageBars=groups, screen=screen, print=printing, errors=errors, inputSha256=sha)
    (args.output/'pagination.json').write_text(json.dumps(result, indent=2)+'\n')
    print('Bars per page:', [len(bars) for bars in groups], flush=True)
    assert sha == hashlib.sha256(args.session.read_bytes()).hexdigest()
    assert not errors, errors
    assert printing['bars'] == screen['bars'] and len(printing['bars']) > 0
    assert [bar for group in groups for bar in group] == printing['bars'], 'Missing or duplicated bars'
    assert printing['digit'] == screen['digit'], 'Print reduced numeral size'
    if args.expect_no_orphan:
        assert len(groups) == 1 or len(groups[-1]) >= 2, f'Orphan final page: {groups[-1]}'


if __name__ == '__main__':
    main()
