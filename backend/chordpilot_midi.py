"""Dependency-free SMF type 1 export of existing ChordPilot detections."""
from math import isfinite
from struct import pack

PPQ = 960
GM_DRUMS = {"kick": 36, "snare": 38, "hihat": 42, "tom": 47, "cymbal": 49}


def _number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and isfinite(value)


def _list(value):
    return value if isinstance(value, list) else []


def _events(value):
    return _list(value.get("events")) if isinstance(value, dict) and value.get("ok") else []


def _vlq(value):
    if not 0 <= value <= 0x0FFFFFFF:
        raise ValueError("MIDI event spacing exceeds the file format limit.")
    out = [value & 127]
    while value > 127:
        value >>= 7
        out.append((value & 127) | 128)
    return bytes(reversed(out))


def _track(events):
    payload = bytearray()
    previous = 0
    for tick, _, message in sorted(events, key=lambda item: item[:2]):
        payload += _vlq(tick - previous) + message
        previous = tick
    payload += b"\x00\xff\x2f\x00"
    return b"MTrk" + pack(">I", len(payload)) + payload


def _meta(kind, data):
    return bytes([255, kind]) + _vlq(len(data)) + data


def _notes(events, drum=False):
    """Return note spans by pitch. Ignore missing or malformed detections."""
    groups = {}
    for item in events:
        if not isinstance(item, dict):
            continue
        start = item.get("time" if drum else "start")
        midi = GM_DRUMS.get(str(item.get("instrument"))) if drum else item.get("midi")
        if not _number(start) or start < 0 or type(midi) is not int or not 0 <= midi <= 127:
            continue
        end = start + .05 if drum else item.get("end")
        if not _number(end) or end <= start:
            continue
        attack = item.get("attack_start")
        groups.setdefault(midi, []).append((start, end, attack if _number(attack) else None))
    return groups


def _performance(groups, channel, name, program, to_tick):
    events = [(0, 0, _meta(3, name.encode("ascii")))]
    if program is not None:
        events.append((0, 0, bytes([192 | channel, program])))
    for note, raw in groups.items():
        spans = []
        for start, end, attack in sorted(raw, key=lambda item: (item[0], item[1])):
            left, right = to_tick(start), max(to_tick(start) + 1, to_tick(end))
            if spans:
                prior = spans[-1]
                if prior[0] == left or (attack is not None and prior[2] == attack and left <= prior[1] + 1):
                    # Two bar-local pieces can share the original detected attack.
                    prior[1] = max(prior[1], right)
                    continue
                if left < prior[1]:
                    prior[1] = left
            spans.append([left, right, attack])
        for left, right, _ in spans:
            # End same-pitch notes before any new attack at the same tick.
            # Rhythm confidence is not loudness, so velocity is intentionally neutral.
            events.extend([(left, 2, bytes([144 | channel, note, 80])),
                           (right, 1, bytes([128 | channel, note, 0]))])
    return _track(events)


def render_midi(chart, time_signature):
    bass = [event for bar in _list(chart.get("bars")) if isinstance(bar, dict)
            for event in _list(bar.get("bass_events"))]
    sources = [
        (_notes(bass), 0, "Bass", 33),
        (_notes(_events(chart.get("drums")), drum=True), 9, "Drums", None),
        (_notes(_events(chart.get("melody"))), 1, "Lead melody", 53),
    ]
    if not any(groups for groups, *_ in sources):
        raise ValueError("No detected bass, drum, or melody notes to export as MIDI.")
    bpm = chart.get("tempo")
    if not _number(bpm) or not 4 <= bpm <= 1000:
        bpm = 120
    us_per_quarter = round(60_000_000 / bpm)
    beat_count, denominator = time_signature
    if not 1 <= beat_count <= 255 or denominator not in (1, 2, 4, 8, 16, 32, 64):
        beat_count, denominator = 4, 4
    signature = bytes([beat_count, denominator.bit_length() - 1, 24, 8])
    clock = _track([(0, 0, _meta(3, b"Tempo")),
                    (0, 0, _meta(81, us_per_quarter.to_bytes(3, "big"))),
                    (0, 0, _meta(88, signature))])
    # Preserve source seconds on the exported grid. This first slice writes a
    # constant tempo/meter, not a fitted tempo map or quantized performance.
    def to_tick(seconds):
        return round(seconds * PPQ * 1_000_000 / us_per_quarter)
    parts = [_performance(*source, to_tick=to_tick) for source in sources if source[0]]
    return b"MThd" + pack(">IHHH", 6, 1, len(parts) + 1, PPQ) + clock + b"".join(parts)
