#!/usr/bin/env python3
"""Opt-in, review-only pYIN evidence. Does not modify sessions or export MIDI."""
import argparse
from hashlib import sha256
import json
from math import isfinite
from pathlib import Path

SAMPLE_RATE = 22050
FRAME = 2048
HOP = 220
THRESHOLD = .5
FMIN, FMAX = 85, 760


def number(x):
    return type(x) in (int, float) and isfinite(x)


def digest(path):
    with path.open('rb') as fp:
        file_hash = sha256()
        for block in iter(lambda: fp.read(1024 * 1024), b''):
            file_hash.update(block)
    return file_hash.hexdigest()


def assemble(events, frames, offset, stem_duration, analysis_start, analysis_end, session_duration):
    """Place only wholly contained frames in disjoint, half-open saved-note intervals."""
    if (not all(map(number, (offset, stem_duration, analysis_start, analysis_end, session_duration)))
            or stem_duration <= 0 or session_duration <= 0
            or not 0 <= analysis_start < analysis_end <= stem_duration):
        raise ValueError('Invalid analysis clock')
    half = FRAME / (2 * SAMPLE_RATE)
    previous = 0.
    notes = []
    for i, e in enumerate(events):
        a, b, midi = (e.get(key) for key in ('start','end','midi'))
        if (not number(a) or not number(b) or not 0 <= a < b <= session_duration
                or a < previous or type(midi) is not int or not 0 <= midi <= 127):
            raise ValueError(f'Invalid or overlapping saved note {i}')
        previous = b
        if a < analysis_end + offset and b > analysis_start + offset:
            notes.append(dict(index=i, start=a, end=b, midi=midi, samples=[]))
    ni = 0
    prior_frame = None
    for local, midi, confidence, voiced in frames:
        if (not number(local) or not analysis_start <= local < analysis_end
                or (prior_frame is not None and local <= prior_frame)
                or not number(confidence) or not 0 <= confidence <= 1
                or type(voiced) is not bool
                or (voiced and (not number(midi) or not 0 <= midi <= 127))
                or (not voiced and midi is not None)):
            raise ValueError('Invalid, ambiguous, or out-of-order pitch sample')
        prior_frame = local
        if local - half < analysis_start or local + half > analysis_end:
            continue
        time = local + offset
        while ni < len(notes) and time >= notes[ni]['end']:
            ni += 1
        if ni == len(notes):
            continue
        note = notes[ni]
        if time - half >= note['start'] and time + half <= note['end']:
            note['samples'].append(dict(time=time, midi=midi, voiced=voiced,
                                        confidence=confidence, usable=voiced and confidence >= THRESHOLD))
    return notes


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('session', type=Path)
    parser.add_argument('vocal_wav', type=Path)
    parser.add_argument('--stem-zero-in-session', type=float, required=True,
                        help='Explicit seconds of stem zero on saved session clock; no inference.')
    parser.add_argument('--alignment-evidence', required=True, help='Record how the caller established alignment.')
    parser.add_argument('--source-kind', choices=['original', 'recreated'], required=True)
    parser.add_argument('--start', type=float, required=True, help='Crop start in stem seconds.')
    parser.add_argument('--end', type=float, required=True, help='Crop end in stem seconds.')
    args = parser.parse_args()
    import librosa
    import numpy as np

    data = args.session.read_bytes()
    chart = json.loads(data)['chart']
    melody = chart['melody']
    if not (melody.get('ok') and melody.get('source') in ('vocals', 'vocals_lead')
            and isinstance(melody.get('events'), list) and args.alignment_evidence.strip()):
        parser.error('Expected a saved successful vocal melody and explicit alignment evidence.')
    offset = args.stem_zero_in_session
    duration = melody['duration']
    if not (all(map(number, (args.start, args.end, offset, duration)))
            and 0 <= args.start < args.end and 0 <= args.start + offset < args.end + offset <= duration):
        parser.error('Invalid crop or mapping outside saved melody clock.')
    if args.vocal_wav.suffix.lower() != '.wav':
        parser.error('Evidence tool accepts local decoded WAV only.')
    audio, _ = librosa.load(args.vocal_wav, sr=SAMPLE_RATE, mono=True)
    start = round(args.start * SAMPLE_RATE)
    end = round(args.end * SAMPLE_RATE)
    if not 0 <= start < end <= len(audio) or end - start < FRAME:
        parser.error('Crop must fit within stem and contain at least one whole frame.')
    frequency, voiced, confidence = librosa.pyin(audio[start:end], sr=SAMPLE_RATE, fmin=FMIN,
                                                 fmax=FMAX, frame_length=FRAME, hop_length=HOP,
                                                 center=False)
    frames = [((start + i*HOP + FRAME//2)/SAMPLE_RATE,
               69 + 12 * float(np.log2(hz/440)) if v else None, float(c), bool(v))
              for i, (hz, v, c) in enumerate(zip(frequency, voiced, confidence))]
    notes = assemble(melody['events'], frames, offset, len(audio)/SAMPLE_RATE,
                     start/SAMPLE_RATE, end/SAMPLE_RATE, duration)
    print(json.dumps(dict(schema=1, usage='review-evidence-only',
                          session_sha256=sha256(data).hexdigest(),
                          vocal_wav_sha256=digest(args.vocal_wav),
                          declared_source_kind=args.source_kind,
                          declared_stem_zero_in_session=offset,
                          declared_alignment_evidence=args.alignment_evidence,
                          alignment_independently_verified=False, melody_model=melody.get('model'),
                          melody_fingerprint=melody.get('fingerprint'),
                          melody_source=melody['source'],
                          estimator='librosa pYIN', estimator_version=librosa.__version__,
                          parameters=dict(sample_rate=SAMPLE_RATE, frame_samples=FRAME, hop_samples=HOP,
                                          fmin=FMIN,fmax=FMAX,confidence_floor=THRESHOLD,center=False),
                          stem_crop=[start/SAMPLE_RATE,end/SAMPLE_RATE], notes=notes),
                     indent=2, allow_nan=False))


if __name__ == '__main__':
    main()
