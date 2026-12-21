"""Evaluate selected independently annotated Promises attacks, without using inferred beat times.

Scores only supported, disjoint local neighbourhoods. Pass the original fixture WAV and a
matching saved session/cold chart run; the caller must generate the latter from this WAV.
The original saved session is hash-bound; new charts must include a source_sha256 receipt.
No detector, cache, training, or production decision consumes this file.
"""
import argparse
from collections import Counter
import hashlib
import json
import math
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'backend'))
from chordpilot_chords import parse_candidate_symbol
SAVED_SESSION_HASH = 'f8314c2c538bdf06c7171931b7eacf6c430610f7856c816f276476ef80bb4f13'
PCM_FILE_HASH = 'd8921168fc58c41aaf3dab8bdc82e8405aa9f4b9c17bc7995830dad32be7275d'
PREFIX_FILE_HASH = '8cfdcf7151274314fb78a9f9bf58bb0d000bc56f2e7db36d51d0135156081b1f'


def bound_chart(audio_sha, chart_sha, doc):
    if audio_sha not in (PCM_FILE_HASH, PREFIX_FILE_HASH):
        return False
    return ((audio_sha == PCM_FILE_HASH and chart_sha == SAVED_SESSION_HASH)
            or doc.get('source_sha256') == audio_sha)


def _kind(symbol):
    parsed=parse_candidate_symbol(symbol)
    return parsed['symbol'] if parsed else symbol


def _number(t):
    return isinstance(t,(int,float)) and not isinstance(t,bool) and math.isfinite(t) and t>=0


def targets_from_promises(ref):
    attacks = {(a['bar'],a['beat']):a['time'] for a in ref['attacked_beats']}
    targets = []
    previous = None
    for w in ref['windows']:
        key = w['bar'],w['beat']
        # Interior windows are evidence for a printed symbol, not actual start/end times.
        # Do not infer transitions across missing beats (e.g. bar 25, beats 1 to 4).
        if (key in attacks and previous and w['bar']==previous['bar']
                and 0 < w['beat']-previous['beat'] <= 1
                and _kind(w['chord']) != _kind(previous['chord'])
                and previous['end'] <= attacks[key] <= w['start']):
            targets.append({'bar':key[0],'beat':key[1],'time':attacks[key],
                'uncertainty':ref['timing_uncertainty_seconds'],'from':previous['chord'],'to':w['chord'],
                'split':w.get('split'),'release':None,'overlap':None})
        previous=w
    return targets


def changes(events):
    """Published chord-label transitions, not grid starts or beat pulses.

    Coalesce a repeated label on a barline. Never infer a transition over missing coverage.
    Millisecond tolerance matches the precision of published timestamps.
    """
    previous=None
    times=[]
    for e in sorted(events,key=lambda ev:ev['start']):
        start,end,label=e['start'],e['end'],e['chord']
        if not (_number(start) and _number(end) and end>start and isinstance(label,str) and label.strip()):
            raise ValueError('invalid chord interval')
        if previous:
            gap=start-previous['end']
            if gap < -.001001:
                raise ValueError('overlapping chord events are not a unique timeline')
            if abs(gap)<=.001001 and _kind(previous['chord'])!=_kind(label):
                times.append(start)
        previous=e
    return times


def compare(targets, candidates, radius):
    if not _number(radius) or radius<=0 or not all(_number(x) for x in candidates):
        raise ValueError('invalid time or search radius')
    ordered=sorted(targets,key=lambda r:r['time'])
    prior=None
    result=[]
    for r in ordered:
        t,u=r['time'],r['uncertainty']
        if not (_number(t) and _number(u) and u<=radius) or (prior is not None and t-prior<=2*radius):
            raise ValueError('reference windows must be disjoint with known uncertainty')
        prior=t
        near=sorted((x for x in candidates if abs(x-t)<=radius+1e-10),key=lambda x:(abs(x-t),x))
        chosen=near[0] if near else None
        err=(chosen-t) if near else None
        state=('missed' if err is None else 'within_uncertainty' if abs(err)<=u+1e-10 else 'early' if err<0 else 'late')
        result.append({**r,'state':state,'matched_candidate':chosen,'signed_error_ms':round(1000*err,2) if near else None,
            'distance_outside_uncertainty_ms':round(1000*max(0,abs(err)-u),2) if near else None,
            'additional_candidates':sorted(near[1:])})
    return result


def score_chart(targets,events,radius):
    raw=compare(targets,changes(events),radius)
    coverage=[]
    for e in sorted(events,key=lambda x:x['start']):
        if coverage and e['start']<=coverage[-1][1]+.001001:
            coverage[-1][1]=max(coverage[-1][1],e['end'])
        else:
            coverage.append([e['start'],e['end']])
    for r in raw:
        if not any(a<=r['time']-radius and b>=r['time']+radius for a,b in coverage):
            r.update(state='unscored_gap',matched_candidate=None,signed_error_ms=None,
                     distance_outside_uncertainty_ms=None,additional_candidates=[])
    return raw


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--audio',type=Path,required=True)
    p.add_argument('--chart',type=Path,required=True)
    p.add_argument('--out',type=Path,required=True)
    args=p.parse_args()
    digest=lambda f:hashlib.sha256(f.read_bytes()).hexdigest()
    audio_sig=digest(args.audio)
    if audio_sig not in (PCM_FILE_HASH,PREFIX_FILE_HASH):
        p.error('reference clock requires the exact full or 45s fixture WAV (not the Ogg, a substitute recording or a rebased trim)')
    source=ROOT/'tests/fixtures/chord-references/promises-molina.json'
    d=json.loads(args.chart.read_text(encoding='utf8')); chart=d.get('chart',d)
    evs=[e for b in chart['bars'] for e in b.get('chord_events',[])]
    if not bound_chart(audio_sig,digest(args.chart),d):
        p.error('unbound chart: supply the original saved session or a newly generated chart with its input source_sha256')

    ref=json.loads(source.read_text(encoding='utf8'))
    rows=score_chart(targets_from_promises(ref),evs,.16)
    report={'method':'local onset-only; match nearest published label change (canonical spelling), independent of expected symbol; +/-160 ms search; +/-40 ms original annotation uncertainty',
        'scope':'Selected attacked chord changes only. Other events are unscored. Additional candidates are potential duplicates, not verified false positives. Releases, sustained-note overlaps and continuation of the natural fifth are unlabelled. A supplied generation receipt binds a new chart to its input; partial coverage is unscored.',
        'audio_sha256':audio_sig,'chart_sha256':digest(args.chart),'reference_sha256':digest(source),
        'native_hz':22050,'offset_on_supplied_pcm_s':0,'target_count':len(rows),'counts':dict(Counter(r['state'] for r in rows)),
        'additional_candidate_count':sum(len(r['additional_candidates']) for r in rows),'rows':rows}
    with args.out.open('x', encoding='utf8') as output:
        output.write(json.dumps(report,indent=2)+'\n')

if __name__=='__main__':main()
