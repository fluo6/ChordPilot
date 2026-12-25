"""Explicitly supplied review evidence -> monophonic, melody-only MIDI bends."""
from collections import Counter
from hashlib import sha256
import json
from math import isfinite
from pathlib import Path

_LIMIT = 8 * 1024 * 1024


def _number(value):
    if type(value) not in (int, float):
        return False
    try:
        return isfinite(value)
    except OverflowError:
        return False


def load_melody_contour(path, session_bytes, melody, *, on_read=None):
    if not isinstance(melody, dict) or not melody.get('ok') or melody.get('stale') or melody.get('source') not in ('vocals', 'vocals_lead'):
        raise ValueError('Contour export requires current saved vocal melody.')
    with Path(path).open('rb') as handle:
        raw = handle.read(_LIMIT + 1)
    if len(raw) > _LIMIT:
        raise ValueError('Melody contour is over 8 MiB.')
    if on_read is not None:
        on_read(Path(path), raw)
    data = json.loads(raw)
    if (not isinstance(data, dict) or type(data.get('schema')) is not int or data['schema'] != 1
            or data.get('usage') != 'review-evidence-only'):
        raise ValueError('Choose a version 1 ChordPilot melody contour.')
    fingerprint = melody.get('fingerprint')
    if (data.get('session_sha256') != sha256(session_bytes).hexdigest()
            or not isinstance(fingerprint, str) or not fingerprint
            or data.get('melody_fingerprint') != fingerprint):
        raise ValueError('The contour does not match this saved session.')
    if data.get('melody_source', 'vocals') != melody['source']:
        raise ValueError('The contour does not identify this saved vocal source.')
    notes = data.get('notes')
    events = melody.get('events')
    if not isinstance(notes, list) or not isinstance(events, list):
        raise ValueError('The contour has no valid note list.')
    previous = -1
    for note in notes:
        if not isinstance(note, dict):
            raise ValueError('Malformed contour note.')
        index = note.get('index')
        if (type(index) is not int or not previous < index < len(events)
                or not isinstance(events[index], dict)
                or any(note.get(k) != events[index].get(k) for k in ('start','end','midi'))):
            raise ValueError('Contour notes do not match the saved melody.')
        samples = note.get('samples')
        if not isinstance(samples, list):
            raise ValueError('Malformed contour samples.')
        previous = index
    return notes


def bend_messages(notes, groups, channel, to_tick, exported_spans):
    # Pitch wheel is channel-wide. Use the exact exported spans, not detector
    # fragments that collapsed into a single same-tick attack; exclude those
    # ambiguous identities individually while still refusing polyphonic output.
    spans = sorted(exported_spans)
    if any(end > nxt for (_,end,_),(nxt,_,_) in zip(spans,spans[1:])):
        return []
    exported = set(spans)
    onsets = Counter((to_tick(a), midi) for midi,raw in groups.items() for a,*_ in raw)
    result = []
    def wheel(tick, value):
        return (tick, 1.5, bytes((0xe0 | channel, value & 127, value >> 7)))

    for note in notes:
        start, end, midi = (note.get(k) for k in ('start','end','midi'))
        if not (_number(start) and _number(end) and 0 <= start < end
                and type(midi) is int and 0 <= midi <= 127):
            continue
        a, b = to_tick(start), max(to_tick(start) + 1, to_tick(end))
        if (a,b,midi) not in exported or onsets[a,midi] != 1:
            continue
        # Evidence comes from 220/22050-second frames. Don't sustain a bend
        # through missing measurements or use a lone noisy sample.
        segments = []
        run = []
        prior = start
        for sample in note['samples']:
            time = sample.get('time') if isinstance(sample, dict) else None
            if not _number(time) or not prior < time < end:
                segments = []
                run = []
                break
            pitch = sample.get('midi')
            confidence = sample.get('confidence')
            if (time - prior > .025 or sample.get('usable') is not True
                    or sample.get('voiced') is not True or not _number(pitch)
                    or not _number(confidence) or not .5 <= confidence <= 1
                    or abs(pitch - midi) > 2):
                if run:
                    segments.append((run,min(b, to_tick(time), to_tick(prior + .015))))
                run = []
            prior = time
            if (sample.get('usable') is True and sample.get('voiced') is True
                    and _number(pitch) and _number(confidence) and .5 <= confidence <= 1
                    and abs(pitch - midi) <= 2 and a < to_tick(time) < b):
                run.append((to_tick(time), min(16383, round(8192 + (pitch - midi) * 4096))))
        if run:
            segments.append((run,min(b, to_tick(prior + .015))))
        for run, reset in segments:
            points = dict(run)
            if len(points) < 2:
                continue
            state = 8192
            for tick,value in points.items():
                if value != state:
                    result.append(wheel(tick,value))
                    state = value
            if state != 8192:
                result.append(wheel(reset,8192))
    if not result:
        return []
    # RPN 0: ±2 semitones; leave the registered-parameter selector deselected.
    rpn = [(0,0,bytes((0xb0 | channel, control, value)))
           for control,value in ((101,0),(100,0),(6,2),(38,0),(101,127),(100,127))]
    return rpn + result
