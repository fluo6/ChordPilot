"""Evaluate an audio-generated chart against separate timed reference annotations."""
import argparse
import json
import math
import statistics
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'backend'))
sys.path.insert(0,str(Path(__file__).resolve().parent))
from benchmark_chord_labels import expected as reference_signature, signature
from chordpilot_common import CHORD_QUALITIES


def agreement(expected, actual):
    target, found = reference_signature(expected), signature(actual)
    root = bool(target and found and target[0] == found[0])
    family = False
    if root:
        a,b = CHORD_QUALITIES[target[1]], CHORD_QUALITIES[found[1]]
        seventh = next((n for n in (10,11) if n in a['intervals']), None)
        family = a['third'] == b['third'] and a['fifth'] == b['fifth'] and a['suspension'] == b['suspension'] and (seventh is None or seventh in b['intervals'])
    return {'root':root, 'family':family, 'exact':bool(target and found and target == found),
            'bass':bool(target and found and target[2] == found[2])}


def checked_duration(row, label):
    start, end = row.get('start'), row.get('end')
    if (not all(type(t) in (int, float) and math.isfinite(t) for t in (start, end))
            or not 0 <= start < end):
        raise ValueError(f'Invalid {label} duration: {start!r}, {end!r}')
    return end - start


def detected_timeline(chart):
    events = [event for bar in chart['bars'] for event in bar.get('chord_events',[])]
    for event in events:
        checked_duration(event, 'detected chord')
    ordered = sorted(events, key=lambda event:event['start'])
    if any(a['end'] > b['start'] for a,b in zip(ordered,ordered[1:])):
        raise ValueError('Detected chord intervals overlap; cannot assign one grade to the same elapsed time.')
    return ordered


def score_window(events, window):
    length = checked_duration(window, 'reference window')
    reference_signature(window['chord'])  # Also validate when the detector abstained.
    overlaps = []
    scores = {name:0. for name in ('root','family','exact','bass')}
    for event in events:
        duration = min(event['end'],window['end']) - max(event['start'],window['start'])
        if duration <= 0:
            continue
        overlaps.append({'chord':event['chord'],'seconds':duration})
        for name,correct in agreement(window['chord'],event['chord']).items():
            scores[name] += duration*correct
    return length, overlaps, scores


def evaluate(chart, reference):
    events = detected_timeline(chart)
    rows = []
    for window in reference['windows']:
        length,overlaps,scores = score_window(events,window)
        rows.append({**window,'detected':[{**e,'seconds':round(e['seconds'],4)} for e in overlaps],
                     **{name:round(value/length,4) for name,value in scores.items()}})
    splits = {}
    for split in ['calibration','held_out','all']:
        selected = [row for row in rows if split=='all' or row['split']==split]
        total = sum(row['end']-row['start'] for row in selected)
        splits[split] = {'windows':len(selected),'seconds':round(total,3),**{
            name+'_percent':round(100*sum(row[name]*(row['end']-row['start']) for row in selected)/total,2) if total else None
            for name in ('root','family','exact','bass')}}
    beats = chart['beat_times']
    beat_rows = []
    for target in reference['attacked_beats']:
        nearest = min(beats,key=lambda time:abs(time-target['time']), default=None)
        if nearest is None or not chart['bars']:
            beat_rows.append({**target,'detected_time':nearest,'error_ms':None if nearest is None else round(1000*abs(nearest-target['time']),2),
                              'detected_bar':None,'detected_beat':None})
            continue
        bar_index = max((i for i,bar in enumerate(chart['bars']) if bar['start'] <= nearest+.001),default=0)
        bar = chart['bars'][bar_index]
        beat_number = sum(bar['start']-.001 <= time <= nearest+.001 for time in beats)
        beat_rows.append({**target,'detected_time':nearest,'error_ms':round(1000*abs(nearest-target['time']),2),
            'detected_bar':bar.get('number',bar_index+1),'detected_beat':beat_number})
    errors = [row['error_ms'] for row in beat_rows if row['error_ms'] is not None]
    return {'title':reference['title'],'source_url':reference['source_url'],'settings':chart['analysis_engine']['options'],
        'tempo':chart['tempo'],'key':chart['key'],'chords':splits,'windows':rows,
        'beats':{'annotated_attacks':len(beat_rows),'compared_attacks':len(errors),'median_error_ms':round(statistics.median(errors),2) if errors else None,
            'max_error_ms':max(errors,default=None),'within_50ms':sum(value<=50 for value in errors),
            'correct_bar_and_beat':sum(row['bar']==row['detected_bar'] and row['beat']==row['detected_beat'] for row in beat_rows),'rows':beat_rows},
        'event_count_first_45s':sum(event['start']<45 for event in events),
        'limitations':'Selected windows and attacked beats only; timing uncertainty about 40 ms. Family accepts unprinted extensions but requires a printed seventh. Exact includes extensions and inversion. Not full-song accuracy or calibrated confidence.'}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chart',type=Path,required=True)
    parser.add_argument('--reference',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args()
    chart=json.loads(args.chart.read_text(encoding='utf-8'))
    if 'chart' in chart: chart=chart['chart']
    result=evaluate(chart,json.loads(args.reference.read_text(encoding='utf-8')))
    args.output.write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps({key:result[key] for key in ('chords','beats','event_count_first_45s')}))


if __name__=='__main__': main()
