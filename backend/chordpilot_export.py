from __future__ import annotations

import tempfile

from chordpilot_common import *
from chordpilot_structure import project_sections
from chordpilot_chords import parse_candidate_symbol
from chordpilot_midi import render_midi

def _timing_tempo(chart: dict[str, Any]) -> float:
    try:
        value = chart.get("tempo")
        tempo = float(value)
        if isinstance(value, bool) or not math.isfinite(tempo) or tempo <= 0:
            return 120.0
        return max(1.0, tempo)
    except (ValueError, TypeError, OverflowError):
        return 120.0


def bar_chord_events(chart: dict[str, Any], index: int) -> list[dict[str, Any]]:
    """Return valid complete timed events, or a non-mutating legacy bar view."""
    bars = chart.get("bars", [])
    if not 0 <= index < len(bars):
        return []
    bar = bars[index]
    try:
        start = float(bar.get("start", 0) or 0)
        if index + 1 < len(bars):
            end = float(bars[index + 1].get("start", start) or start)
        else:
            end = float(chart.get("duration") or 0)
            if end <= start:
                _, _, beats = export_bar_meter(chart, bar)
                end = start + (60.0 / _timing_tempo(chart)) * beats
    except (TypeError, ValueError, OverflowError):
        return []
    if not math.isfinite(start) or not math.isfinite(end):
        return []
    source = bar.get("chord_events")
    if isinstance(source, list) and source and end > start:
        events = []
        cursor = start
        for event in source:
            if not isinstance(event, dict):
                events = []
                break
            try:
                event_start = float(event.get("start", -1))
                event_end = float(event.get("end", -1))
            except (TypeError, ValueError, OverflowError):
                events = []
                break
            chord = event.get("chord")
            if (not math.isfinite(event_start) or not math.isfinite(event_end)
                    or abs(event_start - cursor) > 1e-6 or event_end <= event_start or event_end > end + 1e-6
                    or not isinstance(chord, str) or not chord.strip()
                    or ("alternatives" in event and not isinstance(event["alternatives"], list))):
                events = []
                break
            events.append(dict(event))
            cursor = event_end
        if events and abs(cursor - end) <= 1e-6:
            return events
    if end <= start:
        return []
    legacy = {"start": start, "end": end, "chord": bar.get("chord") or "N.C."}
    for key in ("confidence", "chord_confidence", "pitch_confidence", "alternatives", "evidence", "bass_reference", "debug"):
        if key in bar:
            legacy[key] = bar[key]
    return [legacy]

def has_valid_stored_events(chart: dict[str, Any], index: int) -> bool:
    bars = chart.get("bars", [])
    if not (0 <= index < len(bars)):
        return False
    bar = bars[index]
    source = bars[index].get("chord_events")
    if not isinstance(source, list) or not source:
        return False
    try:
        start = float(bar.get("start", 0) or 0)
        end = float(bars[index + 1].get("start", start) or start) if index + 1 < len(bars) else float(chart.get("duration") or 0)
        if end <= start:
            _, _, beats = export_bar_meter(chart, bar)
            end = start + (60.0 / _timing_tempo(chart)) * beats
        if not math.isfinite(start) or not math.isfinite(end) or end <= start:
            return False
        cursor = start
        for event in source:
            if not isinstance(event, dict):
                return False
            event_start = float(event["start"])
            event_end = float(event["end"])
            if (not math.isfinite(event_start) or not math.isfinite(event_end) or abs(event_start - cursor) > 1e-6
                    or event_end <= event_start or event_end > end + 1e-6
                    or not isinstance(event.get("chord"), str) or not event["chord"].strip()
                    or ("alternatives" in event and not isinstance(event["alternatives"], list))):
                return False
            cursor = event_end
        return abs(cursor - end) <= 1e-6
    except (KeyError, TypeError, ValueError, OverflowError):
        return False

def chart_bar_end(chart: dict[str, Any], index: int) -> float:
    events = bar_chord_events(chart, index)
    return float(events[-1]["end"]) if events else float(chart.get("duration", 0) or 0)

def event_offset_quarters(chart: dict[str, Any], bar_start: float, event_start: float,
                          beat_type: int | None = None) -> float:
    """Map original seconds to quarter-note offsets, following beat_times when available."""
    denominator = beat_type or parse_time_signature(chart.get("time_signature", "4/4"))[1]
    beat_scale = 4.0 / denominator
    beats = sorted({float(value) for value in chart.get("beat_times", [])
                    if isinstance(value, (int, float)) and math.isfinite(float(value))})
    if len(beats) >= 2:
        def beat_position(time: float) -> float:
            if time <= beats[0]:
                return (time - beats[0]) / (beats[1] - beats[0]) if beats[1] > beats[0] else 0.0
            for beat_index in range(1, len(beats)):
                if time <= beats[beat_index]:
                    span = beats[beat_index] - beats[beat_index - 1]
                    fraction = (time - beats[beat_index - 1]) / span if span > 0 else 0.0
                    return beat_index - 1 + fraction
            span = beats[-1] - beats[-2]
            return len(beats) - 1 + (time - beats[-1]) / span if span > 0 else len(beats) - 1
        return max(0.0, beat_position(event_start) - beat_position(bar_start)) * beat_scale
    tempo = _timing_tempo(chart)
    return max(0.0, (event_start - bar_start) * tempo / 60.0 * beat_scale)

def display_beat_offset(chart: dict[str, Any], bar_start: float, event_start: float) -> str:
    _, denominator = parse_time_signature(chart.get("time_signature", "4/4"))
    units = event_offset_quarters(chart, bar_start, event_start) / (4.0 / max(1, denominator))
    return f"{units:.3g}"

def _saved_piano_events(chart):
    return [event for index, bar in enumerate(chart.get("bars", []))
            for event in (bar.get("chord_events") or bar_chord_events(chart, index))]


def export_chart(chart_path: str, format_name: str, output_path: str, *,
                 reviewed_melody_contour: str | None = None, midi_track: str = 'all',
                 edited_midi_projection: str | None = None,
                 reviewed_drum_velocities: str | None = None,
                 generated_accompaniment: bool = False) -> dict[str, Any]:
    input_bytes = Path(chart_path).read_bytes()
    chart = json.loads(input_bytes.decode("utf8"))
    destination = Path(output_path)
    format_key = format_name.lower()

    contour, velocities = None, None
    result = {}
    if generated_accompaniment and reviewed_drum_velocities is None:
        raise ValueError('Generated accompaniment here requires the combined reviewed export.')
    if reviewed_drum_velocities is not None:
        if (format_key != 'midi' or destination.suffix.lower() != '.mid' or midi_track != 'all'
                or reviewed_melody_contour is None):
            raise ValueError('Combined reviewed drums and bends require all tracks from the matching saved session and a new .mid file.')
        from chordpilot_drum_velocity import match_reviewed_drums
        with Path(reviewed_drum_velocities).open('rb') as handle:
            evidence = handle.read(8 * 1024 * 1024 + 1)
        if len(evidence) > 8 * 1024 * 1024:
            raise ValueError('Reviewed drum velocities exceed 8 MiB.')
        _, velocities = match_reviewed_drums(input_bytes, json.loads(evidence))
        result['reviewed_attacks'] = len(velocities)
    if edited_midi_projection is not None and reviewed_melody_contour is None:
        raise ValueError("An edited MIDI projection requires a reviewed contour.")
    if reviewed_melody_contour is not None:
        if format_key != 'midi' or midi_track not in ('all','melody'):
            raise ValueError('Reviewed contour needs all tracks or melody MIDI.')
        from chordpilot_melody_bends import load_melody_contour
        if not isinstance(chart, dict) or not isinstance(chart.get('chart'), dict):
            raise ValueError('Reviewed contour requires the original saved session.')
        chart = {**chart['chart'], 'midi_track': midi_track}
        contour = load_melody_contour(reviewed_melody_contour, input_bytes, chart.get('melody'))
        inputs = [chart_path, reviewed_melody_contour]
        if reviewed_drum_velocities is not None:
            inputs.append(reviewed_drum_velocities)
        if edited_midi_projection is not None:
            inputs.append(edited_midi_projection)
            projection = json.loads(Path(edited_midi_projection).read_bytes())
            def grid(value):
                return (value.get('tempo'), value.get('time_signature'), value.get('beat_times', []),
                        [(bar.get('start'), bar.get('time_signature')) for bar in value.get('bars', [])])
            if not isinstance(projection, dict) or grid(projection) != grid(chart):
                raise ValueError('The edited chart clock differs from the saved contour session. Save and review a fresh contour.')
            melody, source = projection.get('melody'), chart['melody']
            if (not isinstance(melody, dict) or not melody.get('ok') or melody.get('stale')
                    or not source.get('fingerprint') or melody.get('fingerprint') != source['fingerprint']):
                raise ValueError('The edited chart melody fingerprint differs from the saved contour session.')
            if melody.get('source', 'vocals') != source['source']:
                raise ValueError('The edited chart vocal source differs from the saved contour session.')
            # Never bend an inserted, retimed, repitched or ambiguous note.
            identities = {}
            for index, event in enumerate(melody.get('events', [])):
                key = (event.get('start'), event.get('end'), event.get('midi'))
                identities[key] = None if key in identities else index
            matching = []
            for note in contour:
                index = identities.get((note['start'], note['end'], note['midi']))
                if index is not None:
                    matching.append({**note, 'index': index})
            result.update(matched_contours=len(matching), unmatched_contours=len(contour) - len(matching))
            if velocities is not None:
                from chordpilot_drum_velocity import matched_projection_velocities
                retained = matched_projection_velocities(chart, projection, velocities)
                result.update(reviewed_attacks=len(retained), skipped_reviewed_attacks=len(velocities)-len(retained))
                velocities = retained
            # The supplied edit contains performance lanes; generated chords must come
            # from the original saved chart and only when the explicit option is on.
            if reviewed_drum_velocities is not None:
                projection.pop('accompaniment_events', None)
                if generated_accompaniment:
                    projection['accompaniment_events'] = _saved_piano_events(chart)
            contour = sorted(matching,key=lambda note: note['index'])
            chart = {**projection, 'midi_track': midi_track}
        for input_path in map(Path, inputs):
            if destination.resolve() == input_path.resolve() or (destination.exists() and destination.samefile(input_path)):
                raise ValueError('Write MIDI to a separate output file.')
    elif destination.resolve() == Path(chart_path).resolve() or (
            destination.exists() and destination.samefile(chart_path)):
        raise ValueError("Write the chart to a separate output file.")

    if velocities is not None:
        # Reviewed drum exports must never replace an existing file.
        if generated_accompaniment and edited_midi_projection is None:
            chart["accompaniment_events"] = _saved_piano_events(chart)
        midi = render_midi(chart, reviewed_melody_contour=contour, reviewed_drum_velocities=velocities)
        with destination.open("xb") as handle:
            handle.write(midi)
    else:
        # Write beside the target so replacement never truncates a linked source
        # or exposes a partial chart if rendering or writing fails.
        with tempfile.TemporaryDirectory(dir=destination.parent, prefix=".chordpilot-export-") as directory:
            staged = Path(directory) / "chart"
            _write_chart(chart, format_key, staged, contour)
            staged.replace(destination)

    return {"ok": True, "path": str(destination), "format": format_key, **result}


def _write_chart(chart: dict[str, Any], format_key: str, destination: Path, contour) -> None:
    if format_key == "txt":
        destination.write_text(render_txt(chart), encoding="utf8")
    elif format_key == "csv":
        write_csv(chart, destination)
    elif format_key == "json":
        destination.write_text(json.dumps(chart, indent=2), encoding="utf8")
    elif format_key == "musicxml":
        destination.write_text(render_musicxml(chart), encoding="utf8")
    elif format_key == "midi":
        destination.write_bytes(render_midi(chart, reviewed_melody_contour=contour))
    else:
        raise ValueError(f"Unsupported export format: {format_key}")


def render_txt(chart: dict[str, Any]) -> str:
    project_sections(chart)
    lines = [
        chart.get("title", "Untitled"),
        f"Key: {chart.get('key', 'C')}  Tempo: {chart.get('tempo', 120)}  Time: {chart.get('time_signature', '4/4')}",
        "",
    ]
    current_section = None
    for bar_index, bar in enumerate(chart.get("bars", [])):
        section = bar.get("section") or "Section"
        section_id = bar.get('section_id') or section
        if section_id != current_section:
            current_section = section_id
            lines.extend(["", f"[{section}]"])
        repeat_start = "|:" if bar.get("repeat_start") else "|"
        repeat_end = f" x{bar.get('repeat_end')}" if bar.get("repeat_end") else ""
        lyric = f"  {bar.get('lyrics', '')}" if bar.get("lyrics") else ""
        if has_valid_stored_events(chart, bar_index):
            symbols = " / ".join(f"{display_beat_offset(chart, float(bar.get('start', 0) or 0), float(event['start']))}: {event['chord']}" for event in bar_chord_events(chart, bar_index))
        else:
            symbols = str(bar.get("chord", ""))
        lines.append(f"{repeat_start} {bar.get('number', ''):>3}  {symbols:<24} {repeat_end}{lyric}")
    lines.append("")
    return "\n".join(lines)

def write_csv(chart: dict[str, Any], destination: Path) -> None:
    project_sections(chart)
    has_timed_events = any(has_valid_stored_events(chart, index) for index, _ in enumerate(chart.get("bars", [])))
    fields = ["number", "section", "chord", "lyrics", "start"]
    if has_timed_events:
        fields.append("end")
    fields.extend(["repeat_start", "repeat_end", "notes", "confidence"])
    with destination.open("w", newline="", encoding="utf8") as handle:
        writer = csv.DictWriter(
            handle,
            fieldnames=fields,
        )
        writer.writeheader()
        for index, bar in enumerate(chart.get("bars", [])):
            if not has_timed_events:
                writer.writerow({key: bar.get(key, "") for key in writer.fieldnames})
                continue
            events = bar_chord_events(chart, index)
            timed = has_valid_stored_events(chart, index)
            for event in (events if timed else [{"chord": bar.get("chord", ""), "start": bar.get("start", ""), "end": "", "confidence": bar.get("confidence", "")} ]):
                row = {key: bar.get(key, "") for key in writer.fieldnames}
                row.update({"chord": event["chord"], "start": event["start"], "end": event["end"], "confidence": event.get("confidence", "")})
                writer.writerow(row)

def render_musicxml(chart: dict[str, Any]) -> str:
    project_sections(chart)
    score = ET.Element("score-partwise", version="3.1")
    movement = ET.SubElement(score, "movement-title")
    movement.text = chart.get("title", "Untitled")

    part_list = ET.SubElement(score, "part-list")
    score_part = ET.SubElement(part_list, "score-part", id="P1")
    part_name = ET.SubElement(score_part, "part-name")
    part_name.text = "Chord Chart"

    part = ET.SubElement(score, "part", id="P1")
    previous_meter = None

    for index, bar in enumerate(chart.get("bars", []), start=1):
        measure = ET.SubElement(part, "measure", number=str(bar.get("number", index)))
        beats, beat_type, measure_beats = export_bar_meter(chart, bar)
        meter = (beats, beat_type)
        pickup = measure_beats < beats
        if pickup:
            measure.set("implicit", "yes")
        if meter != previous_meter:
            attributes = ET.SubElement(measure, "attributes")
            if index == 1:
                ET.SubElement(attributes, "divisions").text = "96"
                key = ET.SubElement(attributes, "key")
                chart_key = str(chart.get("key", "C"))
                ET.SubElement(key, "fifths").text = str(key_to_fifths(chart_key))
                ET.SubElement(key, "mode").text = "minor" if chart_key.endswith("m") else "major"
            time = ET.SubElement(attributes, "time")
            ET.SubElement(time, "beats").text = str(beats)
            ET.SubElement(time, "beat-type").text = str(beat_type)
            if index == 1:
                clef = ET.SubElement(attributes, "clef")
                ET.SubElement(clef, "sign").text = "G"
                ET.SubElement(clef, "line").text = "2"
        previous_meter = meter

        if bar.get("repeat_start"):
            barline = ET.SubElement(measure, "barline", location="left")
            ET.SubElement(barline, "bar-style").text = "heavy-light"
            ET.SubElement(barline, "repeat", direction="forward")

        if index == 1:
            tempo = chart.get("tempo")
            if (isinstance(tempo, (int, float)) and not isinstance(tempo, bool)
                    and math.isfinite(tempo) and 4 <= tempo <= 1000):
                # Nominal written tempo, consistent with MIDI's quarter BPM.
                # Do not invent a beat unit for ambiguous compound-meter pulses.
                value = str(tempo)
                direction = ET.SubElement(measure, "direction", placement="above")
                mark = ET.SubElement(ET.SubElement(direction, "direction-type"), "metronome")
                ET.SubElement(mark, "beat-unit").text = "quarter"
                ET.SubElement(mark, "per-minute").text = value
                ET.SubElement(direction, "sound", tempo=value)

        previous = chart['bars'][index-2] if index > 1 else {}
        if bar.get('section') and (bar.get('section_id') or bar['section']) != (previous.get('section_id') or previous.get('section')):
            direction = ET.SubElement(measure, 'direction', placement='above')
            ET.SubElement(ET.SubElement(direction, 'direction-type'), 'rehearsal').text = bar['section']
        events = bar_chord_events(chart, index - 1)
        quarter_notes = measure_beats * 4 / beat_type
        measure_ticks = round(quarter_notes * 96)
        for event in events:
            harmony = chord_to_harmony(event["chord"], chart.get("key", ""))
            offset = round(event_offset_quarters(
                chart, float(bar.get("start", 0) or 0), float(event["start"]), beat_type) * 96)
            # Recorded-clock events belong to this saved bar. An extrapolated
            # beat grid or a rounded final offset may sit past the written
            # meter; keep the harmony within the measure without retiming
            # saved events, CSV or MIDI.
            offset = min(offset, max(0, measure_ticks - 1))
            if offset:
                ET.SubElement(harmony, "offset").text = str(offset)
            measure.append(harmony)

        if bar.get("lyrics"):
            direction = ET.SubElement(measure, "direction", placement="above")
            direction_type = ET.SubElement(direction, "direction-type")
            ET.SubElement(direction_type, "words").text = str(bar.get("lyrics", ""))

        note = ET.SubElement(measure, "note")
        ET.SubElement(note, "rest", {} if pickup else {"measure": "yes"})
        ET.SubElement(note, "duration").text = str(measure_ticks)
        if pickup:
            # A measure rest uses its duration, not a fixed note type. Pickups
            # use an explicit rest type when one simple or dotted type fits.
            types = {4: "whole", 2: "half", 1: "quarter", .5: "eighth", .25: "16th"}
            if quarter_notes in types:
                ET.SubElement(note, "type").text = types[quarter_notes]
            elif quarter_notes / 1.5 in types:
                ET.SubElement(note, "type").text = types[quarter_notes / 1.5]
                ET.SubElement(note, "dot")

        if bar.get("repeat_end"):
            barline = ET.SubElement(measure, "barline", location="right")
            ET.SubElement(barline, "bar-style").text = "light-heavy"
            ET.SubElement(barline, "repeat", direction="backward", times=str(bar["repeat_end"]))

    ET.indent(score, space="  ")
    return "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n" + ET.tostring(score, encoding="unicode")

def _musicxml_symbol(symbol: str) -> str:
    clean = (symbol or "").strip().replace("♭", "b").replace("♯", "#").replace("−", "-").replace("–", "-")
    # The half-diminished sign already contains the seventh quality.
    clean = re.sub(r"ø7(?=/|$)", "ø", clean)
    return re.sub(r"^([A-Ga-g][#b]?\s*)-(?=M[79](?:/|$))", r"\1m", clean)


def chord_to_harmony(symbol: str, key: str = "") -> ET.Element:
    if (symbol or "").strip().lower() in {"n.c.", "nc", "no chord", "no-chord"}:
        harmony = ET.Element("harmony")
        # MusicXML 3.1 requires a root or function before kind. A no-chord
        # indication has no root; use the empty function rather than add a pitch.
        ET.SubElement(harmony, "function")
        kind = ET.SubElement(harmony, "kind")
        kind.text = "none"
        kind.set("text", symbol or "N.C.")
        return harmony
    display_symbol = symbol or "C"
    symbol = _musicxml_symbol(symbol)
    flats = {"F#": "Gb", "C#": "Db"} if key == "Gb" else {}
    if flats:
        respelled = re.sub(r"^(F#|C#)|(?<=/)(F#|C#)$", lambda match: flats[match[0]], symbol)
        if respelled != symbol:
            display_symbol = respelled
        symbol = respelled
    root_name, kind_text = parse_chord_symbol(symbol)
    root_name = flats.get(root_name, root_name)
    harmony = ET.Element("harmony")
    root = ET.SubElement(harmony, "root")
    ET.SubElement(root, "root-step").text = root_name[0] if root_name else "C"
    if len(root_name) > 1 and root_name[1] in {"#", "b"}:
        ET.SubElement(root, "root-alter").text = "1" if root_name[1] == "#" else "-1"
    kind = ET.SubElement(harmony, "kind")
    kind.text = kind_text
    kind.set("text", display_symbol)
    candidate = parse_candidate_symbol(symbol)
    if candidate and candidate["bass"] is not None:
        # Use the written inversion, not the recognition engine's chromatic
        # canonical spelling (e.g. Db must not become C# in a Gb chart).
        bass_match = re.search(r"/([A-Ga-g][#b]?)$", symbol.strip().replace(" ", ""))
        bass_name = bass_match[1].capitalize() if bass_match else PITCH_NAMES[candidate["bass"]]
        bass_name = flats.get(bass_name, bass_name)
        bass = ET.SubElement(harmony, "bass")
        ET.SubElement(bass, "bass-step").text = bass_name[0]
        if len(bass_name) > 1:
            ET.SubElement(bass, "bass-alter").text = "1" if bass_name[1] == "#" else "-1"
    if candidate and candidate["quality"] in {"add9", "madd9"}:
        degree = ET.SubElement(harmony, "degree")
        ET.SubElement(degree, "degree-value").text = "9"
        ET.SubElement(degree, "degree-alter").text = "0"
        ET.SubElement(degree, "degree-type").text = "add"
    alterations = {"6/9": [(9, 0)], "m6/9": [(9, 0)], "7#9": [(9, 1)],
        "7b5": [(5, -1)], "7#5": [(5, 1)], "7b9": [(9, -1)],
        "7#11": [(11, 1)], "maj7#11": [(11, 1)], "7b13": [(13, -1)],
        "9#11": [(11, 1)],
        "mmaj9": [(9, 0)], "7b9#11": [(9, -1), (11, 1)],
        "7#9#11": [(9, 1), (11, 1)]}
    for value, alteration in alterations.get(candidate["quality"], []) if candidate else []:
        degree = ET.SubElement(harmony, "degree")
        ET.SubElement(degree, "degree-value").text = str(value)
        ET.SubElement(degree, "degree-alter").text = str(alteration)
        ET.SubElement(degree, "degree-type").text = "alter" if value == 5 else "add"
    # MusicXML extended kinds include their conventional stack of thirds.
    # Our named formulas omit specific degrees; explicit semantics avoid
    # adding wrong pitches in independent score readers. The kind text
    # already spells the user's chord, so do not print the modifiers twice.
    formula_adjustments = {
        "11": [(3, 0, "subtract")],
        "13": [(11, 0, "subtract")],
        "maj13": [(11, 0, "subtract")],
        "13#11": [(9, 0, "subtract"), (11, 1, "alter")],
        "13b9": [(11, 0, "subtract"), (9, -1, "alter")],
    }
    for value, alteration, action in formula_adjustments.get(candidate["quality"], []) if candidate else []:
        degree = ET.SubElement(harmony, "degree", {"print-object": "no"})
        ET.SubElement(degree, "degree-value").text = str(value)
        ET.SubElement(degree, "degree-alter").text = str(alteration)
        ET.SubElement(degree, "degree-type").text = action
    if candidate and candidate["quality"] in {"7sus4", "9sus4"}:
        kind.text = "suspended-fourth"
        for value, alteration in [(7, -1)] + ([(9, 0)] if candidate["quality"] == "9sus4" else []):
            degree = ET.SubElement(harmony, "degree")
            ET.SubElement(degree, "degree-value").text = str(value)
            ET.SubElement(degree, "degree-alter").text = str(alteration)
            ET.SubElement(degree, "degree-type").text = "add"
    return harmony

def parse_chord_symbol(symbol: str) -> tuple[str, str]:
    symbol = _musicxml_symbol(symbol)
    candidate = parse_candidate_symbol(symbol)
    if candidate:
        # The normalizer already recognizes aliases such as M7, -7, min9
        # and °7. Derive all supported kinds from its normalized quality,
        # rather than reinterpreting the original spelling a second time.
        kinds = {
            "": "major", "m": "minor", "7": "dominant", "maj7": "major-seventh",
            "m7": "minor-seventh", "dim": "diminished", "aug": "augmented",
            "sus2": "suspended-second", "sus4": "suspended-fourth",
            "6": "major-sixth", "m6": "minor-sixth", "6/9": "major-sixth",
            "m6/9": "minor-sixth", "dim7": "diminished-seventh",
            "mmaj7": "major-minor", "m7b5": "half-diminished",
            "add9": "major", "madd9": "minor", "9": "dominant-ninth",
            "m9": "minor-ninth", "maj9": "major-ninth", "11": "dominant-11th",
            "m11": "minor-11th", "13": "dominant-13th", "maj13": "major-13th",
            "7#9": "dominant", "7sus4": "suspended-fourth", "9sus4": "suspended-fourth",
            "7b5": "dominant", "7#5": "dominant", "7b9": "dominant", "7#11": "dominant",
            "7b13": "dominant", "maj7#11": "major-seventh",
            "9#11": "dominant-ninth", "13#11": "dominant-13th", "13b9": "dominant-13th",
            "mmaj9": "major-minor", "7b9#11": "dominant", "7#9#11": "dominant",
        }
        root = re.match(r"^([A-Ga-g][#b]?)", symbol.strip())
        return (root[1].capitalize() if root else PITCH_NAMES[candidate["root"]],
                kinds[candidate["quality"]])
    clean = (symbol or "C").strip().split()[0].split("/")[0]
    if len(clean) >= 2 and clean[1] in {"#", "b"}:
        root = clean[:2]
        suffix = clean[2:]
    else:
        root = clean[:1] or "C"
        suffix = clean[1:]

    suffix_lower = suffix.lower()
    if suffix in {"M9", "M13"}:
        suffix_lower = "maj" + suffix[1:]
    extended_kinds = {"maj9": "major-ninth", "m9": "minor-ninth", "9": "dominant-ninth", "11": "dominant-11th", "m11": "minor-11th", "13": "dominant-13th", "maj13": "major-13th"}
    if suffix_lower in extended_kinds:
        return root, extended_kinds[suffix_lower]
    if suffix_lower.startswith("dim"):
        return root, "diminished"
    if suffix_lower.startswith("aug") or suffix_lower.startswith("+"):
        return root, "augmented"
    if suffix_lower.startswith("m") and not suffix_lower.startswith("maj"):
        if "7" in suffix_lower:
            return root, "minor-seventh"
        return root, "minor"
    if suffix_lower.startswith("maj7"):
        return root, "major-seventh"
    if "7" in suffix_lower:
        return root, "dominant"
    if suffix_lower.startswith("sus"):
        return root, "suspended-fourth"
    return root, "major"

def parse_time_signature(value: str, fallback: tuple[int, int] = (4, 4)) -> tuple[int, int]:
    try:
        beats, beat_type = map(int, str(value).split("/", 1))
        return (beats, beat_type) if beats > 0 and beat_type > 0 else fallback
    except (TypeError, ValueError):
        return fallback

def export_bar_meter(chart: dict[str, Any], bar: dict[str, Any]) -> tuple[int, int, int]:
    fallback = parse_time_signature(chart.get("time_signature", "4/4"))
    beats, beat_type = parse_time_signature(bar.get("time_signature"), fallback)
    pickup = bar.get("pickup_beats")
    measure_beats = pickup if isinstance(pickup, int) and not isinstance(pickup, bool) and 0 < pickup < beats else beats
    return beats, beat_type, measure_beats

def duration_type(beats: int) -> str:
    return "whole" if beats >= 4 else "half" if beats == 2 else "quarter"

def key_to_fifths(key: str) -> int:
    lookup = {
        "Cb": -7,
        "Gb": -6,
        "Db": -5,
        "Ab": -4,
        "Eb": -3,
        "Bb": -2,
        "F": -1,
        "C": 0,
        "G": 1,
        "D": 2,
        "A": 3,
        "E": 4,
        "B": 5,
        "F#": 6,
        "C#": 7,
    }
    # Same circle-of-fifths order as the major lookup, using relative minors.
    minor_keys = ("Abm", "Ebm", "Bbm", "Fm", "Cm", "Gm", "Dm", "Am",
                  "Em", "Bm", "F#m", "C#m", "G#m", "D#m", "A#m")
    if key in minor_keys:
        return minor_keys.index(key) - 7
    return lookup.get(str(key), 0)
