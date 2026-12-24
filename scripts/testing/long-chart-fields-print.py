"""Private actual renderer file:// audit, stub bridge; no audio loaded.
Only aggregate results printed. PDFs contain user chart material, do not include in review archive."""
from pathlib import Path
import argparse,os
from playwright.sync_api import sync_playwright
import hashlib,json,re,subprocess,sys
parser=argparse.ArgumentParser(description=__doc__)
parser.add_argument('session',type=Path)
parser.add_argument('output',type=Path)
args=parser.parse_args()
repo=Path(__file__).resolve().parents[2]
here=args.output.resolve();here.mkdir(parents=True,exist_ok=True)
src=args.session
before=hashlib.sha256(src.read_bytes()).hexdigest()
source=json.loads(src.read_text())['chart']
chart={k:source[k] for k in ['key','title','tempo','duration','time_signature','beat_times','bars'] if k in source}
chart['bars']=[{k:b[k] for k in ['number','start','section','section_id','chord','chord_events','pickup_beats','time_signature','lyrics','notes','confidence','repeat_start','repeat_end'] if k in b} for b in source['bars']]
assert chart['bars'] and [b['number'] for b in chart['bars']]==list(range(1,len(chart['bars'])+1)), 'Use a nonempty session with sequential bar numbers.'
qa_tokens=[f'QALYRIC{i:02d}' for i in range(24)]
note_tokens=[f'QANOTE{i:02d}' for i in range(24)]
chart['bars'][min(34,len(chart['bars'])-1)]['lyrics']=' '.join(qa_tokens[:12])+'\n'+' '.join(qa_tokens[12:])
chart['bars'][min(34,len(chart['bars'])-1)]['notes']=' '.join(note_tokens)
chart['bars'][min(34,len(chart['bars'])-1)]['repeat_start']=True
chart['bars'][min(34,len(chart['bars'])-1)]['repeat_end']=3
summary={}
with sync_playwright() as pw:
  browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_BIN'),args=['--no-sandbox','--allow-file-access-from-files'])
  page=browser.new_page(viewport={'width':1600,'height':1000})
  errors=[]
  page.on('pageerror',lambda e:errors.append(str(e)))
  page.add_init_script("window.chordPilot = {onBackendLog() {},isWebRuntime:false};")
  page.goto((repo/'src/renderer/index.html').as_uri(),wait_until='load')
  page.evaluate("""async chart => {
     state.chart=chart; state.selectedIndex=0;state.activeIndex=0;
     ensureChartKeyState(chart);renderMeta();openEditorPanel('table');
     renderBars(); await document.fonts.ready;
  }""",chart)
  state_before=page.evaluate('JSON.stringify(state.chart.bars)')
  for kind in ['table','grid','chordpro','ireal','spreadsheet']:
    page.evaluate("""async kind => {
      state.chartRenderer=elements.chartRendererInput.value=kind;
      renderChartPreview(); await document.fonts.ready;
      await prepareChartPrint();
    }""",kind)
    selector={'table':'#barsTable tbody tr','grid':'.measure-cell','chordpro':'.chordpro-measure','ireal':'.ireal-measure','spreadsheet':'.spreadsheet-measure'}[kind]
    ids=page.locator(selector).evaluate_all('(nodes)=>nodes.map(n=>Number(n.dataset.index))')
    expected=list(range(len(chart['bars'])))
    assert list(dict.fromkeys(ids))==expected,(kind,len(ids))
    pdf=here/f'print-{kind}.pdf'
    page.pdf(path=str(pdf),prefer_css_page_size=True, print_background=True)
    out=subprocess.check_output(['pdftotext','-layout',str(pdf),'-'],encoding='utf8')
    summary[kind]={'pages':out.count('\f'),'ordered_bars_in_dom':len(set(ids)),
      'lyric_tokens_in_pdf':sum(t in out for t in qa_tokens),
      'note_tokens_in_pdf':sum(t in out for t in note_tokens)}
    if kind=='table':
        printed=[int(x) for x in re.findall(r'^\s*(\d+)\s{2,}\S',out,re.M)]
        summary[kind]['ordered_rows_in_pdf']=printed==list(range(1,len(chart['bars'])+1))
        assert summary[kind]['ordered_rows_in_pdf']
    if kind=='chordpro':
        # One opening square bracket for each measure, preceding the first timed chord.
        summary[kind]['timed_measure_brackets']=len(re.findall(r'\|:?\s*\[[^\]\n]*?\s@\d',out))
    page.evaluate('setCompactChartPrinting(false)')
    assert page.evaluate('JSON.stringify(state.chart.bars)')==state_before
  browser.close()
assert hashlib.sha256(src.read_bytes()).hexdigest()==before
summary['page_errors']=errors
summary['input_sha256']=before
print(json.dumps(summary,indent=2))
assert not errors,errors
assert summary['table']['lyric_tokens_in_pdf']==24
assert summary['table']['note_tokens_in_pdf']==24
assert summary['grid']['lyric_tokens_in_pdf']==24
assert summary['chordpro']['lyric_tokens_in_pdf']==24
assert summary['chordpro']['timed_measure_brackets']==len(chart['bars'])
