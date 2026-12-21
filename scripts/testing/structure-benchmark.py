"""Evaluate source-time structure without feeding reference labels to inference."""
from __future__ import annotations

import argparse
import json
import math
import os
import tempfile
import sys
import time
import tracemalloc
from contextlib import nullcontext
from collections import defaultdict
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[2] / 'backend'))
from chordpilot_structure import validate_segments, analyze_structure, STRUCTURE_VERSION


def _scores(matched, predicted, reference):
    precision = matched / predicted if predicted else float(not reference)
    recall = matched / reference if reference else float(not predicted)
    return {'precision':precision,'recall':recall,'f1':2*precision*recall/(precision+recall) if precision+recall else 0.}


def boundary_metrics(reference, prediction, tolerance):
    ref, pred = sorted(reference)[1:-1], sorted(prediction)[1:-1]
    i = j = matched = 0
    while i < len(ref) and j < len(pred):
        if abs(ref[i]-pred[j]) <= tolerance:
            matched+=1;i+=1;j+=1
        elif pred[j] < ref[i]:j+=1
        else:i+=1
    return {**_scores(matched,len(pred),len(ref)), 'matched':matched,'reference':len(ref),'predicted':len(pred)}


def group_metrics(reference,prediction):
    # Continuous duration-weighted pairwise agreement. No letter alignment or
    # fixed-rate sampling is needed; unknown groups are distinct occurrences.
    cells, ref_total, pred_total = defaultdict(float), defaultdict(float), defaultdict(float)
    for i, left in enumerate(reference):
        for j, right in enumerate(prediction):
            overlap = max(0.,min(left['end'],right['end'])-max(left['start'],right['start']))
            if overlap:
                a = left.get('group') or ('unknown-reference',i)
                b = right.get('group') or ('unknown-prediction',j)
                cells[a,b]+=overlap;ref_total[a]+=overlap;pred_total[b]+=overlap
    return _scores(sum(value**2 for value in cells.values()),sum(value**2 for value in pred_total.values()),sum(value**2 for value in ref_total.values()))


def role_metrics(reference,prediction):
    """Duration agreement with explicit abstention coverage; groups are not roles."""
    known={'intro','verse','pre_chorus','chorus','post_chorus','bridge','solo','instrumental','breakdown','outro','start','end','break','silence'}
    def role(row):
        value=row.get('role') if 'role' in row else row.get('label')
        value=value.replace('-','_') if isinstance(value,str) else value
        value='instrumental' if value=='inst' else value
        return value if value in known else None
    total=covered=correct=0.
    confusion=defaultdict(float)
    for left in reference:
        expected=role(left)
        if expected is None:continue
        total+=left['end']-left['start']
        for right in prediction:
            overlap=max(0.,min(left['end'],right['end'])-max(left['start'],right['start']))
            if not overlap:continue
            predicted=role(right)
            covered+=overlap if predicted is not None else 0.
            correct+=overlap if predicted==expected else 0.
            confusion[expected,predicted or 'unknown']+=overlap
    return {'reference_seconds':total,'covered_seconds':covered,'correct_seconds':correct,
            'duration_accuracy':correct/total if total else None,
            'coverage':covered/total if total else None,
            'covered_accuracy':correct/covered if covered else None,
            'confusion_seconds':[{'reference':a,'predicted':b,'seconds':value} for (a,b),value in sorted(confusion.items())]}


def _source_hash(value):
    value=value.get('chart',value.get('prediction',value))
    return value.get('source_hash') or value.get('structure',value).get('analysis',{}).get('source_hash')


def _document(value):
    value=value.get('chart',value.get('prediction',value))
    structure = value.get('structure',value)
    if 'analysis' in structure:
        # Evaluate automatic predictions even when a saved manual overlay exists.
        return {'duration':value.get('duration',structure.get('analysis',{}).get('segments',[{}])[-1].get('end',0)
                                  if structure.get('analysis',{}).get('segments') else 0),
                'segments':structure.get('analysis',{}).get('segments',[])}
    return value


def evaluate(reference,prediction):
    ref_hash,pred_hash=_source_hash(reference),_source_hash(prediction)
    if ref_hash and pred_hash and ref_hash!=pred_hash:
        raise ValueError('Recording content hashes must match; do not compare different recordings.')
    reference_status=reference.get('annotation_status','unspecified')
    window=reference.get('evaluation_window')
    original=prediction.get('chart',prediction.get('prediction',prediction))
    if 'bar_starts' in reference:
        bar_starts, grid_source = reference['bar_starts'], 'reference'
    else:
        bar_starts = [bar.get('start') for bar in original.get('bars',[])]
        grid_source = 'prediction' if bar_starts else 'unavailable'
    reference,prediction = _document(reference),_document(prediction)
    duration = reference.get('duration')
    if prediction.get('duration') != duration:raise ValueError('Recording durations must match; do not silently rescale references.')
    if window is None:
        lo,hi=0.,duration
    elif (isinstance(window,list) and len(window)==2 and
          all(type(x) in (float,int) and math.isfinite(x) for x in window) and 0<=window[0]<window[1]<=duration):
        lo,hi=window
    else:
        raise ValueError('evaluation_window must be a valid [start,end] interval on the source clock.')

    def checked(document,start,end):
        rows=[{**row,'id':row.get('id',str(i))} for i,row in enumerate(document.get('segments',[]))]
        if any(type(row.get(k)) not in (int,float) for row in rows for k in ('start','end')):
            raise ValueError('Segments must use numeric source times.')
        relative=[{**r,'start':r['start']-start,'end':r['end']-start} for r in rows]
        if not validate_segments(relative,end-start):
            raise ValueError('Reference and prediction must each partition their complete declared source-time range.')
        return rows
    def clip(rows):
        return [{**r,'start':max(lo,r['start']),'end':min(hi,r['end'])}
                for r in rows if r['start']<hi and r['end']>lo]
    ref=checked(reference,lo,hi)
    pred=clip(checked(prediction,0.,duration))
    boundaries=lambda rows: [row['start'] for row in rows]+([hi] if rows else [])
    baseline=[{'start':lo,'end':hi,'group':'A'}] if hi>lo else []
    legacy=legacy_groups=None
    if (isinstance(bar_starts,list) and bar_starts
            and all(type(value) in (int,float) and 0 <= value < duration for value in bar_starts)
            and all(a < b for a,b in zip(bar_starts,bar_starts[1:]))):
        # Historical baseline exists only in the evaluator, never in inference.
        plan=((4,'intro'),(8,'verse'),(8,'chorus'),(8,'verse'),(8,'chorus'),(8,'bridge'),(8,'chorus'),(4,'outro'))
        index=step=0;start=0.;template=[]
        while index<len(bar_starts):
            length,label=plan[step%len(plan)];index+=length;step+=1
            end=bar_starts[index] if index<len(bar_starts) else duration
            if end>start:template.append({'start':start,'end':end,'group':label})
            start=end
        scored_template=clip(template)
        legacy={str(t):boundary_metrics(boundaries(ref),boundaries(scored_template),t) for t in (.5,3.)}
        legacy_groups=group_metrics(ref,scored_template)
    elif grid_source != 'unavailable':
        grid_source = 'invalid ' + grid_source
    return {'duration':duration,'scored_seconds':hi-lo,'scored_source_window':[lo,hi],
            'one_group_boundaries':{str(t):boundary_metrics(boundaries(ref),boundaries(baseline),t) for t in (.5,3.)},
            'legacy_template_groups':legacy_groups,'segments':{'reference':len(ref),'predicted':len(pred)},
            'boundaries':{str(t):boundary_metrics(boundaries(ref),boundaries(pred),t) for t in (.5,3.)},
            'groups':group_metrics(ref,pred),'one_group_baseline':group_metrics(ref,baseline),
            'roles':role_metrics(ref,pred),'reference_status':reference_status,
            'recording_identity':'content hash matched' if ref_hash and pred_hash else 'not verified by both content hashes',
            'legacy_template_grid_source':grid_source,
            'legacy_template_boundaries':legacy if legacy is not None else 'Unavailable: no valid bar grid supplied.'}


def process_resources():
    """Capture this benchmark process, not optional child decoders or GPU allocations."""
    rss = None
    if sys.platform.startswith('linux') or sys.platform == 'darwin':
        import resource
        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        if sys.platform.startswith('linux'):
            rss *= 1024  # Linux returns KiB; macOS returns bytes.
    elif sys.platform == 'win32':
        import ctypes
        from ctypes import wintypes
        class ProcessMemoryCounters(ctypes.Structure):
            _fields_ = [('cb', wintypes.DWORD), ('PageFaultCount', wintypes.DWORD)] + [
                (name, ctypes.c_size_t) for name in ('PeakWorkingSetSize', 'WorkingSetSize',
                    'QuotaPeakPagedPoolUsage', 'QuotaPagedPoolUsage', 'QuotaPeakNonPagedPoolUsage',
                    'QuotaNonPagedPoolUsage', 'PagefileUsage', 'PeakPagefileUsage')]
        get_handle = ctypes.windll.kernel32.GetCurrentProcess
        get_handle.restype = wintypes.HANDLE
        get_memory = ctypes.windll.psapi.GetProcessMemoryInfo
        get_memory.argtypes = [wintypes.HANDLE, ctypes.POINTER(ProcessMemoryCounters), wintypes.DWORD]
        data = ProcessMemoryCounters()
        data.cb = ctypes.sizeof(data)
        if get_memory(get_handle(), ctypes.byref(data), data.cb):
            rss = data.PeakWorkingSetSize
    return {'process_cpu_seconds': time.process_time(), 'peak_process_rss_bytes': rss}


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--reference',type=Path)
    parser.add_argument('--prediction',type=Path)
    parser.add_argument('--audio',type=Path)
    parser.add_argument('--grid',type=Path,help='Existing chart or {duration,bars}; labels are ignored by inference.')
    parser.add_argument('--cold-cache', action='store_true', help='Run with an isolated empty cache.')
    parser.add_argument('--output',type=Path,required=True)
    args=parser.parse_args()
    if bool(args.audio)==bool(args.prediction):parser.error('Supply exactly one of --audio or --prediction.')
    report={'algorithm':STRUCTURE_VERSION,'semantic_accuracy':'See evaluation.roles when a role-annotated reference is supplied.'}
    if args.audio:
        grid=json.loads(args.grid.read_text(encoding='utf-8-sig')) if args.grid else {}
        grid=grid.get('chart',grid)
        with tempfile.TemporaryDirectory(prefix='chordpilot-structure-') if args.cold_cache else nullcontext() as cache:
            saved_cache = os.environ.get('CHORDPILOT_CACHE_DIR')
            if cache is not None:
                os.environ['CHORDPILOT_CACHE_DIR'] = cache
            try:
                tracemalloc.start();started=time.perf_counter()
                prediction=analyze_structure(args.audio,grid)
                report['elapsed_seconds']=time.perf_counter()-started
                report['peak_traced_bytes']=tracemalloc.get_traced_memory()[1]
                report.update(process_resources())
            finally:
                tracemalloc.stop()
                if cache is not None:
                    if saved_cache is None: os.environ.pop('CHORDPILOT_CACHE_DIR', None)
                    else: os.environ['CHORDPILOT_CACHE_DIR'] = saved_cache
        report['cold_cache'] = args.cold_cache
        report['memory_measurement']='Peak own-process RSS includes imports and tracing overhead; traced bytes cover Python allocations only. Neither includes child processes or GPU allocations.'
        report['prediction']=prediction
    else:
        prediction=json.loads(args.prediction.read_text(encoding='utf-8-sig'))
        value=prediction.get('chart',prediction.get('prediction',prediction))
        report['algorithm']=value.get('engine') or value.get('structure',value).get('analysis',{}).get('engine') or 'saved prediction; engine unspecified'
    if args.reference:
        evaluated={'duration':prediction['analysis']['segments'][-1]['end'] if prediction.get('analysis',{}).get('segments') else 0,
                   'structure':prediction,'bars':grid.get('bars',[])} if args.audio else prediction
        report['evaluation']=evaluate(json.loads(args.reference.read_text(encoding='utf-8-sig')),evaluated)
    else:report['evaluation']='No independent reference supplied; this is a smoke run, not accuracy evidence.'
    args.output.parent.mkdir(parents=True,exist_ok=True)
    args.output.write_text(json.dumps(report,indent=2,allow_nan=False),encoding='utf8')
    print(json.dumps({key:value for key,value in report.items() if key!='prediction'},indent=2))


if __name__=='__main__':main()
