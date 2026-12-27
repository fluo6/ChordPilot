"""Evaluate a tutorial and original recording separately against selected reference labels."""
import argparse
import importlib.util
import json
from pathlib import Path
import statistics

spec=importlib.util.spec_from_file_location('timed_chord_metrics',Path(__file__).with_name('timed-chord-benchmark.py'))
chords=importlib.util.module_from_spec(spec)
spec.loader.exec_module(chords)


def bass_metrics(reference, events, tolerance=.18):
    targets=reference['bass_events']
    selected=[(i,event) for i,event in enumerate(events) if any(a<=event['start']<b for a,b in reference['bass_windows'])]
    used_targets,used_events=set(),set()
    matches=[]
    def pairs(expected,detected,allow):
        # Maximize one-to-one attack count before minimizing timing distance.
        expected,detected=sorted(expected),sorted(detected)
        scores=[[(0,0.)]*(len(detected)+1) for _ in range(len(expected)+1)]
        moves={}
        for a,(time,i) in enumerate(expected,1):
            for b,(onset,j) in enumerate(detected,1):
                choices=[(scores[a-1][b],(a-1,b)),(scores[a][b-1],(a,b-1))]
                error=abs(time-onset)
                if error<=tolerance and allow(i,j):
                    count,cost=scores[a-1][b-1]
                    choices.append(((count+1,cost-error),(a-1,b-1)))
                scores[a][b],moves[a,b]=max(choices,key=lambda choice:choice[0])
        a,b=len(expected),len(detected)
        while a and b:
            previous=moves[a,b]
            if previous==(a-1,b-1):
                yield expected[a-1][1],detected[b-1][1]
            a,b=previous

    octave=0
    windows=sorted(reference['bass_windows'])
    if any(not a<b for a,b in windows) or any(b>c for (_,b),(c,_) in zip(windows,windows[1:])):
        raise ValueError('Expected nonoverlapping bass evaluation windows')
    for start,stop in windows:
        expected=[(e['time'],i) for i,e in enumerate(targets) if start<=e['time']<stop]
        observed=[(e['start'],j) for j,e in selected if start<=e['start']<stop]
        for midi in {targets[i]['midi'] for _,i in expected}:
            left=[v for v in expected if targets[v[1]]['midi']==midi]
            right=[v for v in observed if events[v[1]]['midi']==midi]
            for i,j in pairs(left,right,lambda i,j: True):
                used_targets.add(i);used_events.add(j)
                matches.append({'reference':targets[i],'detected':events[j],
                                'cursor_distance_ms':round(abs(targets[i]['time']-events[j]['start'])*1000,2)})
        for pc in {targets[i]['midi']%12 for _,i in expected if i not in used_targets}:
            left=[v for v in expected if v[1] not in used_targets and targets[v[1]]['midi']%12==pc]
            right=[v for v in observed if v[1] not in used_events and events[v[1]]['midi']%12==pc]
            octave+=sum(1 for _ in pairs(left,right,lambda i,j: targets[i]['midi']!=events[j]['midi']))
    missed=[target for i,target in enumerate(targets) if i not in used_targets]
    unmatched=[event for j,event in selected if j not in used_events]
    return {'expected':len(targets),'matched':len(matches),'missed':len(missed),
        'unmatched_detections':len(unmatched),'octave_errors':octave,
        'note_recall_percent':round(100*len(matches)/len(targets),2) if targets else None,
        'note_precision_percent':round(100*len(matches)/len(selected),2) if selected else None,
        'by_kind':{kind:{'expected':sum(t['kind']==kind for t in targets),'matched':sum(m['reference']['kind']==kind for m in matches)} for kind in sorted({t['kind']for t in targets})},
        'median_cursor_distance_ms':round(statistics.median(m['cursor_distance_ms'] for m in matches),2) if matches else None,
        'intro_false_attacks':sum(any(w['start']<=event['start']<w['end'] for w in reference['bass_silence']) for event in events),
        'unmatched_attacks_near_ghosts':sum(any(abs(event['start']-ghost['time'])<.10 for ghost in reference['ghost_events']) for event in unmatched),
        'matches':sorted(matches,key=lambda row:row['reference']['time']),'missed_notes':missed,'unmatched_notes':unmatched}


def chord_metrics(chart,reference):
    events=chords.detected_timeline(chart)
    totals={name:0. for name in ('root','family','exact','bass')}
    rows=[]
    duration=0.
    for window in reference['chord_windows']:
        length,overlaps,values=chords.score_window(events,window)
        duration+=length
        found=[{**e,'seconds':round(e['seconds'],3)} for e in overlaps]
        for key in totals:totals[key]+=values[key]
        rows.append({**window,'detected':found,**{key+'_percent':round(100*value/length,2)for key,value in values.items()}})
    return {'windows':len(rows),'seconds':round(duration,3),**{key+'_percent':round(100*value/duration,2) if duration else None for key,value in totals.items()},'rows':rows}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--reference',type=Path,required=True)
    parser.add_argument('--output',type=Path,required=True)
    for name in ('tutorial','original'):
        parser.add_argument('--'+name+'-bass',type=Path,required=True)
        parser.add_argument('--'+name+'-chart',type=Path,required=True)
    parser.add_argument('--onset-tolerance',type=float,default=.18)
    args=parser.parse_args();ref=json.loads(args.reference.read_text())
    report={'reference':ref['title'],'onset_tolerance_seconds':args.onset_tolerance,
        'limitation':'Selected TAB attacks only. Matching is one-to-one; cursor distance is not independently annotated acoustic-onset error. Original performance may differ from cover.'}
    for name in ('tutorial','original'):
        bass=json.loads(getattr(args,name+'_bass').read_text())['events']
        chart=json.loads(getattr(args,name+'_chart').read_text(encoding='utf8'))
        report[name]={'analysis':chart.get('analysis_engine',{}),
                      'bass':bass_metrics(ref,bass,args.onset_tolerance),'chords':chord_metrics(chart,ref)}
    args.output.write_text(json.dumps(report,indent=2)+'\n')
    print(json.dumps({name:{'bass':{k:v for k,v in report[name]['bass'].items()if k not in ('matches','missed_notes','unmatched_notes')},
        'chords':{k:v for k,v in report[name]['chords'].items()if k!='rows'}}for name in ('tutorial','original')}))


if __name__=='__main__':main()
