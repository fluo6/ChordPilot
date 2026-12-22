"""Run against the local ChordPilot web app with Python Playwright and Chromium."""
import json, os, sys
from pathlib import Path
from playwright.sync_api import sync_playwright

SETUP = """() => {
  const parts = [['F#dim7','Bbm7b5/Eb','C6/9/G','D7b9#11/F#'],
                 ['Abmaj7','Ebm9/Bb'], ['F#dim7'], ['C', 'C7/G', 'N.C.']];
  const starts = [[0,1,2,3], [0,2], [0], [0,1,3]];
  state.chart = {title:'Chord typography proof', key:'C', tempo:60,
    time_signature:'4/4', duration:16, bars:parts.map((chords,i)=>({
      number:i+1, start:i*4, end:i*4+4, chord:chords[0], section:'Verse',
      chord_events:chords.map((chord,j)=>({chord,start:i*4+starts[i][j],end:i*4+(starts[i][j+1]??4)}))
    }))};
  state.selectedIndex = -1;
  state.chordDisplayPreferences = {style:'jazz',roots:'letters'};
  if (elements.simplifyChordsInput) elements.simplifyChordsInput.checked=false;
  openEditorPanel('table');
  renderChartPreview();
}"""
with sync_playwright() as p:
    b = p.chromium.launch(executable_path=os.environ.get('CHROMIUM'), args=['--no-sandbox'])
    page = b.new_page(viewport={'width': 1440,'height': 900})
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    page.goto(sys.argv[1])
    page.wait_for_function("typeof renderChartPreview === 'function'")
    page.evaluate(SETUP)
    print(page.evaluate("state.chart.bars.map((_,i)=>chordEventsForBar(i).map(x=>x.chord))"),flush=True)
    report = []
    for mode in ['ireal','grid']:
      for width in [1440, 760]:
        page.set_viewport_size({'width':width,'height':900})
        page.evaluate("(mode)=>{state.chartRenderer=mode;renderChartPreview()}",mode)
        page.evaluate("document.fonts.ready")
        page.wait_for_timeout(175)
        data=page.evaluate("""() => [...document.querySelectorAll('#chartPreview .chord-beat-track')].map(track => {
          const labels=[...track.querySelectorAll('.chord-beat-symbol')];
          const bounds=labels.map(e=>e.getBoundingClientRect());
          const tr=track.getBoundingClientRect();
          return {count:labels.length, stacked:labels.some(e=>e.querySelector('sup.chord-upper')&&e.querySelector('sub.chord-lower')),
                  guides:[...track.querySelectorAll('.chord-beat-tick')].filter(e=>getComputedStyle(e).visibility==='visible' && getComputedStyle(e).display!=='none').length,
                  slash:labels.some(e=>e.querySelector('svg.chord-slash')), noWrap: labels.every(e=>getComputedStyle(e).whiteSpace==='nowrap'),
                  fits:bounds.every((r,i)=>r.left>=tr.left-.75 && r.right<=tr.right+.75 && (!i||r.left>=bounds[i-1].right-.75)),
                  sized:labels.map(e=>parseFloat(getComputedStyle(e).fontSize)), beats:[...track.querySelectorAll('.chord-beat-event')].map(e=>e.dataset.start)};
        })""")
        report.append({'mode':mode,'width':width,'bars':data})
    page.evaluate("""() => {
      state.chartRenderer='ireal'; state.chordDisplayPreferences.roots='tonic'; renderChartPreview()
    }""")
    assert page.locator('.chord-beat-symbol[aria-label="♯4°7"] .chord-upper').all_text_contents() == ['♯','♯']
    assert page.locator('.chord-beat-symbol[aria-label="1 6/9/5"] .chart-chord-bass').inner_text() == '5'
    page.evaluate("state.chordDisplayPreferences.roots='letters';renderChartPreview()")
    if len(sys.argv)>2:
        page.set_viewport_size({'width':1440,'height':900})
        page.evaluate("state.chartRenderer='ireal';renderChartPreview()")
        page.wait_for_timeout(250)
        page.locator('.ireal-chart').screenshot(path=str(Path(sys.argv[2])/'chord-typography.png'))
        page.evaluate("prepareChartPrint()")
        page.pdf(path=str(Path(sys.argv[2])/'chord-typography.pdf'), prefer_css_page_size=True)
    print(json.dumps({'checks':report,'errors':errors},ensure_ascii=False,indent=2))
    assert not errors
    assert all([r['count'] for r in x['bars']]==[4,2,1,3] for x in report), 'fixture should expose four, two, one and three chord bars'
    assert all(x['bars'][0]['beats']==['0','1','2','3'] and x['bars'][3]['beats']==['12','13','15'] for x in report)
    assert all(x['bars'][0]['stacked'] and x['bars'][0]['slash'] for x in report), 'chart needs stacked accidentals/qualities and drawn slash'
    assert all([r['guides'] for r in x['bars']]==[4,4,0,4] for x in report), 'clean charts should show beat guides only where timing needs them'
    page.evaluate("chartWorkspace.detail='detailed';applyChartWorkspacePresentation()")
    assert page.locator('.ireal-measure[data-index="2"] .chord-beat-tick:visible').count() == 4
    assert all(r['noWrap'] and r['fits'] for x in report for r in x['bars']), 'labels must fit without wrapping or overlap'
    assert all(x['bars'][0]['sized'][0]<x['bars'][2]['sized'][0] for x in report), 'only dense bars should get smaller notation'

if len(sys.argv) > 3:
    saved = json.loads(Path(sys.argv[3]).read_text(encoding='utf-8-sig'))['chart']
    # Real timings, meter, section labels and chord symbols only; no audio or detector traces.
    chart = {key:saved[key] for key in ('title','key','tempo','duration','time_signature','beat_times')}
    bar_keys = ('number','section','section_id','start','repeat_start','repeat_end','time_signature','pickup_beats','chord','chord_events')
    chart['bars']=[{key:bar[key] for key in bar_keys if key in bar} for bar in saved['bars']]
    for bar in chart['bars']:
        bar['chord_events']=[{k:event[k] for k in ('start','end','chord')} for event in bar.get('chord_events', [])]
    with sync_playwright() as p:
        browser=p.chromium.launch(executable_path=os.environ.get('CHROMIUM'),args=['--no-sandbox'])
        page=browser.new_page(viewport={'width':1440,'height':990})
        issues=[]
        page.on('pageerror', lambda e:issues.append(str(e)))
        page.goto(sys.argv[1])
        page.wait_for_function("typeof renderChartPreview === 'function'")
        page.evaluate("""chart => {
          state.chart=chart; state.selectedIndex=-1;
          state.chartRenderer='ireal'; state.chordDisplayPreferences={style:'jazz',roots:'letters'};
          if(elements.simplifyChordsInput) elements.simplifyChordsInput.checked=false;
          openEditorPanel('table'); renderChartPreview();
        }""",chart)
        page.evaluate("document.fonts.ready")
        page.evaluate("finishChartLayout()")
        counts=page.evaluate("""() => {
          const tracks = [...document.querySelectorAll('.ireal-chart .chord-beat-track')];
          let overlaps=0, spills=0, labelsCount=0, events=0;
          for (const track of tracks) {
            const cell=track.getBoundingClientRect();
            const labels=[...track.querySelectorAll('.chart-chord-symbol')].map(e=>e.getBoundingClientRect());
            labelsCount+=labels.length; events+=track.querySelectorAll('.chord-beat-event').length;
            labels.forEach((r,i)=>{
              if(r.left<cell.left-.75||r.right>cell.right+.75) spills++;
              if(i&&r.left<labels[i-1].right-.75) overlaps++;
            });
          }
          return {bars:tracks.length,events,labels:labelsCount,spills,overlaps};
        }""")
        event_lists = [bar['chord_events'] for bar in chart['bars']]
        assert counts['bars']==len(chart['bars']) and counts['events']==sum(map(len, event_lists))
        duplicates = sum(a['chord']==b['chord'] and abs(a['end']-b['start'])<1e-6
                         for events in event_lists for a,b in zip(events,events[1:]))
        assert counts['labels']==counts['events']-duplicates
        if len(chart['bars']) == 79 and [e['chord'] for e in event_lists[7]] == ['Bbm7']*3:
            bar8 = page.locator('.ireal-measure[data-index="7"]')
            assert bar8.locator('.chord-beat-symbol').count() == 1
            assert bar8.locator('.chord-beat-event').count() == 3
            page.evaluate('updateChartPlayback(19, 7)')
            assert bar8.locator('.chord-beat-event.playing').count() == 1
            assert bar8.locator('.chord-beat-event.playing').get_attribute('data-start') == str(event_lists[7][1]['start'])
            assert bar8.locator('.label-playing .chord-beat-symbol').count() == 1
            page.evaluate('updateChartPlayback(0, -1)')
            assert bar8.locator('.label-playing').count() == 0
        assert counts['spills']==counts['overlaps']==0
        assert not issues
        assert page.evaluate("""() => state.chart.bars.map((bar,i)=>chordEventsForBar(i).map(e=>[e.start,e.end,e.chord]))""") == [
            [[event['start'],event['end'],event['chord']] for event in bar['chord_events']] for bar in chart['bars']
        ]
        print(json.dumps({'real_chart':counts,'errors':issues,'timeline_preserved':True}))
        sheet=page.locator('.ireal-chart').bounding_box()
        row=page.locator('.ireal-row').nth(6).bounding_box()
        page.screenshot(path=str(Path(sys.argv[2])/'real-chart-preview.png'),
            clip={'x':sheet['x'],'y':sheet['y'],'width':sheet['width'],'height':row['y']+row['height']-sheet['y']})
        browser.close()
