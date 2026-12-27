"""Score an existing audio-generated chart against separate reference windows.

The optional reference transitions are explicit records with time, before,
after, source and tolerance_seconds. No onset is inferred from window edges.
"""
import argparse
import json
import math
import sys
from collections import Counter
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'backend'))
sys.path.insert(0, str(Path(__file__).resolve().parent))
from benchmark_chord_labels import expected, signature
from benchmark_boundaries import pair_transitions
from chordpilot_common import CHORD_QUALITIES

METRICS = ('root', 'bass', 'inversion', 'function', 'family', 'quality', 'exact')


def quality_family(quality, include_fifth=False):
    info = CHORD_QUALITIES[quality]
    seventh = tuple(n for n in (10, 11) if n in info['intervals'])
    return (info['third'], seventh, info['suspension'], info['fifth'] if include_fifth else None)


def agreement(target, found):
    if found is None:
        return dict.fromkeys(METRICS, False)
    root, bass = target[0] == found[0], target[2] == found[2]
    quality = root and target[1] == found[1]
    return dict(root=root, bass=bass, inversion=root and bass, quality=quality, exact=quality and bass,
                function=root and quality_family(target[1]) == quality_family(found[1]),
                family=root and quality_family(target[1], True) == quality_family(found[1], True))


def interval(item):
    start, end = float(item['start']), float(item['end'])
    if not (math.isfinite(start) and math.isfinite(end) and 0 <= start < end):
        raise ValueError(f'Invalid interval: {start}–{end}')
    return start, end


def evaluate(events, reference):
    parsed = sorted(((*interval(event), event['chord'], signature(event['chord'])) for event in events),
                    key=lambda event: event[:2])
    if any(a[1] > b[0] + 1e-6 for a, b in zip(parsed, parsed[1:])):
        raise ValueError('Overlapping chart chord events; cannot score duration once.')
    groups = {}
    windows = []
    for window in reference.get('windows', []):
        start, end = interval(window)
        target = expected(window['chord'])
        totals, hits = Counter(), []
        for a, b, label, found in parsed:
            overlap = min(end, b)-max(start, a)
            if overlap <= 0:
                continue
            totals['coverage'] += overlap
            for metric, yes in agreement(target, found).items():
                totals[metric] += overlap * yes
            hits.append({'chord': label, 'seconds': round(overlap, 6)})
        totals['seconds'] = end-start
        totals['windows'] = 1
        for split in {'all', window.get('split') or 'unclassified'}:
            groups.setdefault(split, Counter()).update(totals)
        windows.append({**window, 'predictions': hits,
                        **{k: round(totals[k] / totals['seconds'], 6) for k in ('coverage', *METRICS)}})
    changes = [(b[0], a[3], b[3]) for a, b in zip(parsed, parsed[1:])
               if abs(a[1]-b[0]) <= .001001 and a[3] and b[3] and a[3] != b[3]]
    boundaries = sorted(reference.get('transitions', []), key=lambda row: row['time'])
    targets = []
    for boundary in boundaries:
        when, tolerance = float(boundary['time']), float(boundary['tolerance_seconds'])
        if not (math.isfinite(when) and math.isfinite(tolerance) and when >= 0 and tolerance > 0):
            raise ValueError('Transition requires finite nonnegative time and positive tolerance.')
        targets.append((when, (expected(boundary['before']), expected(boundary['after'])), tolerance))
    matched = pair_transitions(targets, [(t, (a, b)) for t, a, b in changes])
    matches, coverage = [], {}
    for boundary, (when, _, _), index in zip(boundaries, targets, matched):
        source = boundary['source']
        found = changes[index][0] if index is not None else None
        summary = coverage.setdefault(source, {'matched': 0, 'total': 0})
        summary['total'] += 1
        summary['matched'] += found is not None
        matches.append({**boundary, 'found_time': found,
                        'signed_error_ms': round(1000 * (found-when), 3) if found is not None else None})
    return {'scores': {group: {'evaluation_seconds': round(c['seconds'], 6), 'windows': c['windows'],
                               **{k: round(c[k]/c['seconds'], 6) for k in ('coverage', *METRICS)}}
                       for group, c in groups.items()},
            'windows': windows, 'transitions': matches, 'boundary_coverage': coverage,
            'counts': {'stored_events': len(parsed), 'contiguous_label_changes': len(changes)},
            'notes': 'Selected-window duration, not whole-song accuracy. Function checks third, seventh and suspension; '
                     'family also checks fifth. Quality requires same root and suffix; exact also requires same bass. '
                     'Timing compares only explicit same-label transitions; empty coverage means no reference, not a pass.'}


def main():
    p = argparse.ArgumentParser(description=__doc__)
    for field in ('chart', 'reference', 'output'):
        p.add_argument('--' + field, type=Path, required=True)
    args = p.parse_args()
    chart = json.loads(args.chart.read_text(encoding='utf-8'))
    chart = chart.get('chart', chart)
    events = chart.get('events') if 'events' in chart else [
        event for bar in chart['bars'] for event in bar.get('chord_events', [])]
    result = evaluate(events, json.loads(args.reference.read_text(encoding='utf-8')))
    args.output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')


if __name__ == '__main__':
    main()
