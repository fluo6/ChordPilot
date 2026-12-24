from pathlib import Path
from playwright.sync_api import sync_playwright
import argparse,hashlib,json,os
parser=argparse.ArgumentParser(description='Actual Chromium regression using a disposable copy of an existing session and long section labels.')
parser.add_argument('session',type=Path)
args=parser.parse_args()
repo=Path(__file__).resolve().parents[2];src=args.session
sha=hashlib.sha256(src.read_bytes()).hexdigest()
source=json.loads(src.read_text())['chart']
chart={k:source[k] for k in ['key','title','tempo','duration','time_signature','beat_times','bars'] if k in source}
chart['bars']=[{k:b[k] for k in ['number','start','section','section_id','chord','chord_events','pickup_beats','time_signature','lyrics','notes','confidence','repeat_start','repeat_end'] if k in b} for b in source['bars']]
assert len(chart['bars'])>=2
for i in [0,1]:
 chart['bars'][i]['section']=f'QA section {i+1} '+('ABCDEFGHIJKL'*8)
 chart['bars'][i]['section_id']=f'qa-section-{i}'
with sync_playwright() as pw:
 browser=pw.chromium.launch(executable_path=os.environ.get('CHROMIUM_BIN'),args=['--no-sandbox','--allow-file-access-from-files'])
 page=browser.new_page(viewport={'width':1600,'height':1000})
 page.add_init_script("window.chordPilot={onBackendLog(){},isWebRuntime:false}")
 page.goto((repo/'src/renderer/index.html').as_uri())
 page.evaluate("""async chart=>{state.chart=chart;state.selectedIndex=0;state.activeIndex=0;ensureChartKeyState(chart);renderMeta();openEditorPanel('table');state.chartRenderer='ireal';renderBars();await document.fonts.ready;await prepareChartPrint()}""",chart)
 for media in ['print','screen']:
  page.emulate_media(media=media)
  d=page.evaluate("""()=>{const nodes=[...document.querySelectorAll('.ireal-section-label')], result=[]; nodes.forEach((node,i)=>{let r=node.getBoundingClientRect(), next=nodes[i+1]?.getBoundingClientRect(), row=node.parentElement.getBoundingClientRect(); if(i<2)result.push({label:i,rect:[r.top,r.bottom,r.height],row:[row.top,row.bottom,row.height],overlapWithNext:next?Math.max(0,Math.min(r.bottom,next.bottom)-Math.max(r.top,next.top)):0})});return result}""")
  print(media,json.dumps(d))
  assert len(d)==2 and all(v['overlapWithNext']<.01 and v['rect'][1]<=v['row'][1]+.01 for v in d)
  positions=page.evaluate("""()=>[...document.querySelectorAll('.ireal-row')].flatMap(row=>{const r=row.getBoundingClientRect();return [...row.querySelectorAll('.ireal-measure')].map(m=>{const c=m.getBoundingClientRect();return [Number(m.dataset.index),c.left>=r.left-.1&&c.right<=r.right+.1]})})""")
  assert positions==[[i,True] for i in range(len(chart['bars']))]
 browser.close()
assert hashlib.sha256(src.read_bytes()).hexdigest()==sha
