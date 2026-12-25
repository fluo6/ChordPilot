"""SMF type 1 export of ChordPilot detections and optional generated accompaniment."""
from bisect import bisect_right
from math import isfinite
from struct import pack

from chordpilot_melody_bends import bend_messages

PPQ = 960
ACCOMPANIMENT_NAME = "Generated accompaniment (chart chords)"
GM_DRUMS = {"kick": 36, "snare": 38, "hihat": 42, "tom": 47, "cymbal": 49}


def _number(value):
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return isfinite(value)
    except OverflowError:
        return False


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


def _notes(events, drum=False, reviewed_bass=False):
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
        groups.setdefault(midi, []).append((start, end, attack if _number(attack) else None,
                                            reviewed_bass and item.get("reviewed_start") is True,
                                            reviewed_bass and item.get("reviewed_end") is True))
    return groups


def _performance(groups, channel, name, program, to_tick, melody_contour=None, *, drum_velocities=None):
    events = [(0, 0, _meta(3, name.encode("ascii")))]
    if program is not None:
        events.append((0, 0, bytes([192 | channel, program])))
    applied_drum_attacks = set() if drum_velocities else None
    exported_spans = [] if melody_contour else None
    for note, raw in groups.items():
        spans = []
        for start, end, attack, reviewed_start, reviewed_end in sorted(raw, key=lambda item: (item[0], item[1])):
            left, right = to_tick(start), max(to_tick(start) + 1, to_tick(end))
            if spans:
                prior = spans[-1]
                # Keep the raw one-tick rounding allowance unless an edit
                # moved either edge at this particular join.
                tolerance = 0 if prior[3] or reviewed_start else 1
                if prior[0] == left or (attack is not None and prior[2] == attack and left <= prior[1] + tolerance):
                    # Two bar-local pieces can share the original detected attack.
                    if right > prior[1]:
                        prior[1], prior[3] = right, reviewed_end
                    elif right == prior[1]:
                        prior[3] |= reviewed_end
                    continue
                if left < prior[1]:
                    prior[1] = left
            spans.append([left, right, attack, reviewed_end])
        for left, right, _, _ in spans:
            if exported_spans is not None:
                exported_spans.append((left,right,note))
            # End same-pitch notes before any new attack at the same tick.
            # Detector confidence is not loudness. Neutral is the default.
            key = (left, note)
            if applied_drum_attacks is not None and key in drum_velocities:
                applied_drum_attacks.add(key)
            velocity = drum_velocities.get(key, 80) if drum_velocities else 80
            events.extend([(left, 2, bytes([144 | channel, note, velocity])),
                           (right, 1, bytes([128 | channel, note, 0]))])
    if applied_drum_attacks is not None and applied_drum_attacks != set(drum_velocities):
        raise ValueError("A reviewed drum attack collapses into an earlier exported note.")
    if melody_contour:
        events.extend(bend_messages(melody_contour, groups, channel, to_tick, exported_spans))
    return _track(events)


def _signature(value):
    try:
        beats, denominator = map(int, str(value).split("/", 1))
        if 1 <= beats <= 255 and denominator in (1, 2, 4, 8, 16, 32, 64):
            return beats, denominator
    except (TypeError, ValueError):
        pass
    return None


def _clock(chart, bars, name="Tempo"):
    bpm = chart.get("tempo")
    if not _number(bpm) or not 4 <= bpm <= 1000:
        bpm = 120
    default_meter = _signature(chart.get("time_signature")) or (4, 4)
    marks = {0.: default_meter}
    for bar in bars:
        start = bar.get("start")
        meter = _signature(bar.get("time_signature")) or default_meter
        if _number(start) and start >= 0:
            marks[start] = meter
    # Quarter-note beat timestamps have an unambiguous PPQ meaning. Do not
    # guess whether a detected pulse in e.g. 6/8 is an eighth or dotted quarter.
    beats = _list(chart.get("beat_times"))
    intervals = []
    if all(d == 4 for _, d in marks.values()) and len(beats) >= 2:
        if all(_number(value) and value >= 0 for value in beats):
            intervals = [b - a for a, b in zip(beats, beats[1:])]
            if not all(.05 <= step <= 8 for step in intervals):
                intervals = []
    moments, ticks, micros = [0.], [0], [round(60_000_000 / bpm)]
    if intervals:
        periods = [round(lag * 1_000_000) for lag in intervals]
        micros[0] = periods[0]
        first_tick = round(beats[0] * PPQ * 1_000_000 / micros[0])
        for i, period in enumerate(periods):
            current_tick = first_tick + i * PPQ
            if current_tick and period != micros[-1]:
                moments.append(beats[i])
                ticks.append(current_tick)
                micros.append(period)

    def tick_at(seconds):
        segment = bisect_right(moments, seconds) - 1
        delta = (seconds - moments[segment]) * (PPQ * 1_000_000 / micros[segment])
        if not isfinite(delta):
            raise ValueError("MIDI event spacing exceeds the file format limit.")
        tick = ticks[segment] + round(delta)
        return min(tick, ticks[segment + 1]) if segment + 1 < len(ticks) else tick

    events = [(0, 0, _meta(3, name.encode("ascii")))]
    events.extend((tick, 0, _meta(81, us.to_bytes(3, "big"))) for tick, us in zip(ticks, micros))
    previous = None
    for second, (count, denominator) in sorted(marks.items()):
        meter = (count, denominator)
        if meter != previous:
            signature = bytes([count, denominator.bit_length() - 1, 24, 8])
            events.append((tick_at(second), 0, _meta(88, signature)))
            previous = meter
    return _track(events), tick_at


def _accompaniment(events):
    """Block piano voicings from supported chart symbols, never inferred performance."""
    from chordpilot_export_symbols import export_candidate
    from chordpilot_chords import CHORD_QUALITIES

    def voicing(symbol):
        candidate = export_candidate(symbol)
        if candidate is None:
            return ()
        suffix = candidate["quality"]
        root, bass = candidate["root"], candidate["bass"]
        lowest = root if bass is None else bass
        return (48 + lowest, *(60 + root + interval for interval in CHORD_QUALITIES[suffix]["intervals"]
                               if (root + interval) % 12 != lowest))

    spans = []
    for e in _list(events):
        if not isinstance(e, dict):
            continue
        left, right = e.get("start"), e.get("end")
        if not _number(left) or not _number(right) or not 0 <= left < right:
            continue
        spans.append((left, right, voicing(e.get("chord"))))
    runs = []
    for left, right, notes in sorted(spans):
        if runs and left < runs[-1][1] - 1e-6:
            raise ValueError("Generate accompaniment from non-overlapping chart chord events.")
        if runs and notes == runs[-1][2] and abs(left - runs[-1][1]) <= 1e-6:
            runs[-1] = (runs[-1][0], right, notes)
        else:
            runs.append((left, right, notes))
    return _notes([{"start": left, "end": right, "midi": midi}
                   for left, right, notes in runs for midi in notes])


def render_midi(chart, *, reviewed_melody_contour=None, reviewed_drum_velocities=None):
    bars = [bar for bar in _list(chart.get("bars")) if isinstance(bar, dict)]
    bass = [event for bar in bars for event in _list(bar.get("bass_events"))]
    sources = {
        "bass": (_notes(bass, reviewed_bass=True), 0, "Bass", 33),
        "drums": (_notes(_events(chart.get("drums")), drum=True), 9, "Drums", None),
        "melody": (_notes(_events(chart.get("melody"))), 1, "Lead melody", 53),
    }
    choice = chart.get("midi_track", "all")
    if choice not in ("all", "bass", "drums", "melody", "accompaniment"):
        raise ValueError("Choose all tracks, bass, drums, melody, or generated accompaniment for MIDI export.")
    if choice == "accompaniment" or (choice == "all" and "accompaniment_events" in chart):
        generated = _accompaniment(chart.get("accompaniment_events"))
        if not generated:
            raise ValueError("No supported chart chords to generate accompaniment.")
        sources["accompaniment"] = (generated, 2, ACCOMPANIMENT_NAME, 0)
    chosen = tuple(sources.values()) if choice == "all" else (sources[choice],)
    if reviewed_drum_velocities:
        if any(type(v) is not int or not 1 <= v <= 127 for v in reviewed_drum_velocities.values()):
            raise ValueError("Reviewed MIDI velocity must be an integer from 1 to 127.")
        if sources["drums"] not in chosen or not sources["drums"][0]:
            raise ValueError("Reviewed drum velocities require detected drum hits in the exported MIDI.")
    if not any(groups for groups, *_ in chosen):
        track = "bass, drum, or melody" if choice == "all" else choice
        raise ValueError(f"No detected {track} notes to export as MIDI.")
    clock, to_tick = _clock(chart, bars, ACCOMPANIMENT_NAME if choice == "accompaniment" else "Tempo")
    parts = [_performance(*source, to_tick=to_tick,
                          melody_contour=reviewed_melody_contour if source is sources["melody"] else None,
                          drum_velocities=reviewed_drum_velocities if source[1] == 9 else None)
             for source in chosen if source[0]]
    return b"MThd" + pack(">IHHH", 6, 1, len(parts) + 1, PPQ) + clock + b"".join(parts)
