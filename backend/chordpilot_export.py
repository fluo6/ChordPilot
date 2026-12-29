from __future__ import annotations

import tempfile

from chordpilot_common import *
from chordpilot_structure import project_sections
from chordpilot_export_symbols import export_candidate
from chordpilot_midi import render_midi

def _timing_tempo(chart: dict[str, Any]) -> float:
    value = chart.get("tempo")
    # The saved nominal tempo is a quarter-note BPM, as in MIDI export.
    return float(value) if (isinstance(value, (int, float)) and not isinstance(value, bool)
                            and 4 <= value <= 1000) else 120.0

def _matches_bar_end(value, end):
    if abs(value - end) <= 1e-6:
        return True
    scaled = end * 1000
    return math.isfinite(scaled) and abs(value - math.floor(scaled + .5) / 1000) <= 1e-6


def _chart_bars(chart: dict[str, Any]) -> list[dict[str, Any]]:
    raw = chart.get("bars")
    return [bar for bar in raw if isinstance(bar, dict)] if isinstance(raw, list) else []


def bar_chord_events(chart: dict[str, Any], index: int) -> list[dict[str, Any]]:
    """Return valid complete timed events, or a non-mutating legacy bar view."""
    bars = _chart_bars(chart)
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
                _, denominator, beats = export_bar_meter(chart, bar)
                end = start + (60.0 / _timing_tempo(chart)) * beats * 4 / denominator
    except (TypeError, ValueError, OverflowError):
        return []
    if not math.isfinite(start) or not math.isfinite(end):
        return []
    source = bar.get("chord_events")
    if isinstance(source, list) and source and end > start:
        events = []
        cursor = start
        for i, event in enumerate(source):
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
                    or abs(event_start - cursor) > 1e-6 or event_end <= event_start
                    or (event_end > end + 1e-6 and not (i == len(source) - 1 and _matches_bar_end(event_end, end)))
                    or not isinstance(chord, str) or not chord.strip()
                    or ("alternatives" in event and not isinstance(event["alternatives"], list))):
                events = []
                break
            events.append(dict(event))
            cursor = event_end
        if events and _matches_bar_end(cursor, end):
            return events
    if end <= start:
        return []
    legacy = {"start": start, "end": end, "chord": bar.get("chord") or "N.C."}
    for key in ("confidence", "chord_confidence", "pitch_confidence", "alternatives", "evidence", "bass_reference", "debug"):
        if key in bar:
            legacy[key] = bar[key]
    return [legacy]

def has_valid_stored_events(chart: dict[str, Any], index: int) -> bool:
    bars = _chart_bars(chart)
    if not (0 <= index < len(bars)):
        return False
    bar = bars[index]
    source = bars[index].get("chord_events")
    if not isinstance(source, list) or not source:
        return False
    try:
        start = float(bar.get("start", 0) or 0)
        end = float(bars[index + 1].get("start", start) or start) if index + 1 < len(bars) else float(chart.get("duration") or 0)
        if end <= start and index == len(bars) - 1:
            _, denominator, beats = export_bar_meter(chart, bar)
            end = start + (60.0 / _timing_tempo(chart)) * beats * 4 / denominator
        if not math.isfinite(start) or not math.isfinite(end) or end <= start:
            return False
        cursor = start
        for i, event in enumerate(source):
            if not isinstance(event, dict):
                return False
            event_start = float(event["start"])
            event_end = float(event["end"])
            if (not math.isfinite(event_start) or not math.isfinite(event_end) or abs(event_start - cursor) > 1e-6
                    or event_end <= event_start
                    or (event_end > end + 1e-6 and not (i == len(source)-1 and _matches_bar_end(event_end, end)))
                    or not isinstance(event.get("chord"), str) or not event["chord"].strip()
                    or ("alternatives" in event and not isinstance(event["alternatives"], list))):
                return False
            cursor = event_end
        return _matches_bar_end(cursor, end)
    except (KeyError, TypeError, ValueError, OverflowError):
        return False

def chart_bar_end(chart: dict[str, Any], index: int) -> float:
    events = bar_chord_events(chart, index)
    if events:
        return float(events[-1]["end"])
    raw = chart.get("duration", 0) or 0
    if isinstance(raw, bool):
        return 0.0
    try:
        value = float(raw)
    except (TypeError, ValueError, OverflowError):
        return 0.0
    return value if math.isfinite(value) else 0.0

def event_offset_quarters(chart: dict[str, Any], bar_start: float, event_start: float,
                          beat_type: int | None = None, *, bar_end: float | None = None,
                          measure_beats: int | None = None) -> float:
    """Map original seconds to quarter-note offsets, following beat_times when available."""
    denominator = beat_type or parse_time_signature(chart.get("time_signature", "4/4"))[1]
    beat_scale = 4.0 / denominator
    raw_beats = chart.get("beat_times")
    valid_beats = set()
    if isinstance(raw_beats, (list, tuple)):
        for value in raw_beats:
            if not isinstance(value, (int, float)) or isinstance(value, bool):
                continue
            try:
                beat = float(value)
            except OverflowError:
                continue
            if math.isfinite(beat):
                valid_beats.add(beat)
    beats = sorted(valid_beats)
    if (bar_end is not None and measure_beats in (3, 6, 9, 12) and denominator == 8
            and beats and any(abs(t - bar_start) <= .04 for t in beats)
            and any(abs(t - bar_end) <= .04 for t in beats)):
        internal = [t for t in beats if bar_start + .04 < t < bar_end - .04]
        if len(internal) == measure_beats // 3 - 1:
            anchors = [bar_start, *internal, bar_end]
            for i, (left,right) in enumerate(zip(anchors, anchors[1:])):
                if event_start <= right:
                    return max(0.0, i + (event_start-left)/(right-left)) * 1.5
            return measure_beats * .5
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
        if denominator != 4 and bar_end is not None and measure_beats is not None and bar_end > bar_start:
            measure_quarters = measure_beats * 4.0 / denominator
            start_on_beat = any(abs(t - bar_start) <= .04 for t in beats)
            end_on_beat = any(abs(t - bar_end) <= .04 for t in beats)
            internal = [t for t in beats if bar_start + .04 < t < bar_end - .04]
            bar_span = beat_position(bar_end) - beat_position(bar_start)
            if denominator == 8 and measure_beats in (3, 6, 9, 12) and start_on_beat and not end_on_beat:
                if len(internal) == measure_beats // 3 - 1 and (measure_beats > 3 or bar_span < 2.0):
                    result = min(measure_quarters, max(0.0, beat_position(event_start) - beat_position(bar_start)) * 1.5)
                    return result if math.isfinite(result) else 0.0
            if measure_quarters != measure_beats and (
                    (end_on_beat and abs(bar_span - measure_quarters) <= 0.15)
                    or (start_on_beat and not end_on_beat and measure_quarters == round(measure_quarters)
                        and len(internal) == int(measure_quarters) - 1)):
                beat_scale = 1.0
        result = max(0.0, beat_position(event_start) - beat_position(bar_start)) * beat_scale
        return result if math.isfinite(result) else 0.0
    tempo = _timing_tempo(chart)
    result = max(0.0, (event_start - bar_start) * tempo / 60.0)
    return result if math.isfinite(result) else 0.0

def display_beat_offset(chart: dict[str, Any], bar_start: float, event_start: float,
                        beat_type: int | None = None, *, bar_end: float | None = None,
                        measure_beats: int | None = None) -> str:
    denominator = beat_type or parse_time_signature(chart.get("time_signature", "4/4"))[1]
    units = event_offset_quarters(chart, bar_start, event_start, denominator,
                                  bar_end=bar_end, measure_beats=measure_beats) / (4.0 / denominator)
    return f"{units:.3g}"

def _saved_piano_events(chart):
    bars = chart.get("bars")
    if not isinstance(bars, list):
        return []
    events = []
    for index, bar in enumerate(bars):
        if not isinstance(bar, dict):
            continue
        stored = bar.get("chord_events")
        events.extend(stored if isinstance(stored, list) and stored else bar_chord_events(chart, index))
    return events


def _known_export_inputs(payload):
    chart = payload.get("chart", payload)
    audio = payload.get("audio")
    bundle = chart.get("stems") if isinstance(chart, dict) else None
    values = [audio.get("path"), audio.get("coverPath")] if isinstance(audio, dict) else []
    if isinstance(chart, dict):
        values.append(chart.get("source_path"))
        lyrics = chart.get("lyrics")
        if isinstance(lyrics, dict):
            values.append(lyrics.get("source_path"))
    if isinstance(bundle, dict):
        for key in ("stems", "extra_stems"):
            rows = bundle.get(key)
            if isinstance(rows, list):
                values.extend(row.get("path") for row in rows if isinstance(row, dict))
    return [Path(value) for value in values if isinstance(value, str) and value]


def _require_separate_export(destination, inputs):
    dest_resolved = destination.resolve()
    for source in inputs:
        try:
            source_resolved = source.resolve()
        except (OSError, RuntimeError):
            continue
        if dest_resolved == source_resolved:
            raise ValueError("Write the chart to a separate output file.")
        try:
            linked = destination.samefile(source)
        except OSError:
            linked = False
        if linked:
            raise ValueError("Write the chart to a separate output file.")


def export_chart(chart_path: str, format_name: str, output_path: str, *,
                 reviewed_melody_contour: str | None = None, midi_track: str = 'all',
                 edited_midi_projection: str | None = None,
                 reviewed_drum_velocities: str | None = None,
                 generated_accompaniment: bool = False, protected_paths: list[str] | None = None,
                 musicxml_mode: str = "chords") -> dict[str, Any]:
    input_bytes = Path(chart_path).read_bytes()
    chart = json.loads(input_bytes.decode("utf8"))
    if not isinstance(chart, dict):
        raise ValueError("Chart data must be an object.")
    destination = Path(output_path)
    inputs = [Path(chart_path), *_known_export_inputs(chart), *(Path(value) for value in (protected_paths or []) if value),
              *(Path(value) for value in (reviewed_melody_contour, edited_midi_projection, reviewed_drum_velocities) if value)]
    _require_separate_export(destination, inputs)
    format_key = format_name.lower()
    if musicxml_mode not in ("chords", "lead-sheet", "full-score") or (musicxml_mode != "chords" and format_key != "musicxml"):
        raise ValueError("Invalid musicxml mode for this export format.")

    contour, velocities = None, None
    result = {}
    receipts = {}
    if reviewed_melody_contour is not None:
        receipts[Path(chart_path)] = export_receipt(input_bytes)
    def remember(path, raw):
        receipts[Path(path)] = export_receipt(raw)
    def verify_review():
        verify_export_receipts(receipts)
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
        remember(reviewed_drum_velocities, evidence)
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
        melody = chart.get('melody')
        if isinstance(melody, dict) and unavailable_saved_review_component(chart, melody.get('source')):
            raise ValueError('Contour export requires current saved vocal melody.')
        contour = load_melody_contour(reviewed_melody_contour, input_bytes, chart.get('melody'), on_read=remember)
        inputs.append(Path(reviewed_melody_contour))
        if reviewed_drum_velocities is not None:
            inputs.append(Path(reviewed_drum_velocities))
        if edited_midi_projection is not None:
            inputs.append(Path(edited_midi_projection))
            projection_bytes = Path(edited_midi_projection).read_bytes()
            remember(edited_midi_projection, projection_bytes)
            projection = json.loads(projection_bytes)
            def grid(value):
                bars = value.get('bars')
                if not isinstance(bars, list) or any(not isinstance(bar, dict) for bar in bars):
                    raise ValueError('The edited chart clock differs from the saved contour session. Save and review a fresh contour.')
                beat_times = value.get('beat_times')
                return (value.get('tempo'), value.get('time_signature'), [] if beat_times is None else beat_times,
                        [(bar.get('start'), bar.get('time_signature')) for bar in bars])
            if not isinstance(projection, dict) or grid(projection) != grid(chart):
                raise ValueError('The edited chart clock differs from the saved contour session. Save and review a fresh contour.')
            melody, source = projection.get('melody'), chart['melody']
            if (not isinstance(melody, dict) or not melody.get('ok') or melody.get('stale')
                    or not source.get('fingerprint') or melody.get('fingerprint') != source['fingerprint']):
                raise ValueError('The edited chart melody fingerprint differs from the saved contour session.')
            if melody.get('source', 'vocals') != source['source']:
                raise ValueError('The edited chart vocal source differs from the saved contour session.')
            # Never bend an inserted, retimed, repitched or ambiguous note.
            def unique_notes(section):
                events = section.get('events')
                if not isinstance(events, list):
                    raise ValueError('Malformed edited melody events.')
                table = {}
                for index, event in enumerate(events):
                    if not isinstance(event, dict):
                        raise ValueError('Malformed edited melody events.')
                    key = (event.get('start'), event.get('end'), event.get('midi'))
                    if any(isinstance(part, (list, dict, set)) for part in key):
                        raise ValueError('Malformed edited melody events.')
                    table[key] = None if key in table else index
                return table
            source_identities = unique_notes(source)
            identities = unique_notes(melody)
            matching = []
            for note in contour:
                key = (note['start'], note['end'], note['midi'])
                index = identities.get(key) if source_identities.get(key) is not None else None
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
            projection.pop('accompaniment_events', None)
            if reviewed_drum_velocities is not None and generated_accompaniment:
                projection['accompaniment_events'] = _saved_piano_events(chart)
            contour = sorted(matching,key=lambda note: note['index'])
            chart = {**projection, 'midi_track': midi_track}
        else:
            chart.pop('accompaniment_events', None)
    _require_separate_export(destination, inputs)

    if velocities is not None:
        # Reviewed drum exports must never replace an existing file.
        if generated_accompaniment and edited_midi_projection is None:
            chart["accompaniment_events"] = _saved_piano_events(chart)
        midi = render_midi(chart, reviewed_melody_contour=contour, reviewed_drum_velocities=velocities)
        publish_new_export(destination, midi, verify_review)
    else:
        # Write beside the target so replacement never truncates a linked source
        # or exposes a partial chart if rendering or writing fails.
        with tempfile.TemporaryDirectory(dir=destination.parent, prefix=".chordpilot-export-") as directory:
            staged = Path(directory) / "chart"
            if musicxml_mode == "chords":
                _write_chart(chart, format_key, staged, contour)
            else:
                _write_chart(chart, format_key, staged, contour, musicxml_mode)
            verify_review()
            _require_separate_export(destination, inputs)
            staged.replace(destination)

    return {"ok": True, "path": str(destination), "format": format_key, **result}


def _write_chart(chart: dict[str, Any], format_key: str, destination: Path, contour, musicxml_mode: str = "chords") -> None:
    if format_key == "txt":
        destination.write_text(render_txt(chart), encoding="utf8", errors="backslashreplace")
    elif format_key == "csv":
        write_csv(chart, destination)
    elif format_key == "json":
        destination.write_text(json.dumps(chart, indent=2), encoding="utf8")
    elif format_key == "musicxml":
        destination.write_text(render_musicxml(chart, musicxml_mode), encoding="utf8")
    elif format_key == "midi":
        destination.write_bytes(render_midi(chart, reviewed_melody_contour=contour))
    elif format_key == "irealpro":
        destination.write_text(render_irealpro_html(chart), encoding="utf8")
    else:
        raise ValueError(f"Unsupported export format: {format_key}")


def export_repeat_count(value: Any) -> int:
    if isinstance(value, bool):
        return 0
    if isinstance(value, str):
        value = value.strip()
        if not re.fullmatch(r"[0-9]{1,16}", value):
            return 0
        value = int(value)
    if isinstance(value, (int, float)) and 0 < value <= 9007199254740991 and int(value) == value:
        return int(value)
    return 0


def render_txt(chart: dict[str, Any]) -> str:
    project_sections(chart)
    title = chart.get("title")
    title_text = "Untitled" if title is None else str(title)
    lines = [
        title_text,
        f"Key: {chart.get('key', 'C')}  Tempo: {chart.get('tempo', 120)}  Time: {chart.get('time_signature', '4/4')}",
        "",
    ]
    current_section = None
    for bar_index, bar in enumerate(_chart_bars(chart)):
        section = bar.get("section") or "Section"
        section_id = bar.get('section_id') or section
        if section_id != current_section:
            current_section = section_id
            lines.extend(["", f"[{section}]"])
        repeat_start = "|:" if bar.get("repeat_start") else "|"
        repeat_count = export_repeat_count(bar.get("repeat_end"))
        repeat_end = f" x{repeat_count}" if repeat_count else ""
        lyric = f"  {bar.get('lyrics', '')}" if bar.get("lyrics") else ""
        if has_valid_stored_events(chart, bar_index):
            events = bar_chord_events(chart, bar_index)
            _, denominator, beats = export_bar_meter(chart, bar)
            symbols = " / ".join(
                f"{display_beat_offset(chart, float(bar.get('start', 0) or 0), float(event['start']), denominator, bar_end=chart_bar_end(chart, bar_index), measure_beats=beats)}: {event['chord']}"
                for event in events)
        else:
            symbols = str(bar.get("chord", ""))
        number_text = "" if bar.get("number") is None else str(bar.get("number"))
        lines.append(f"{repeat_start} {number_text:>3}  {symbols:<24} {repeat_end}{lyric}")
    lines.append("")
    return "\n".join(lines)


_IREAL_SECTION_CODES = {
    "intro": "*i",
    "verse": "*V",
    "pre-chorus": "*B",
    "prechorus": "*B",
    "chorus": "*A",
    "bridge": "*B",
    "solo": "*C",
    "interlude": "*C",
    "outro": "*D",
    "coda": "*D",
}
_IREAL_TIME_SIGS = {
    "4/4": "T44", "3/4": "T34", "2/4": "T24", "5/4": "T54", "6/4": "T64", "7/4": "T74",
    "6/8": "T68", "7/8": "T78", "9/8": "T98", "12/8": "T12", "2/2": "T22", "3/2": "T32",
}


def _ireal_chord_token(symbol: Any) -> str:
    text = str(symbol or "").strip().replace("♭", "b").replace("♯", "#")
    if not text or text.upper() in {"N", "N.C.", "NC", "NONE"}:
        return "n"
    bass = ""
    if "/" in text:
        head, tail = text.rsplit("/", 1)
        bm = re.fullmatch(r"([A-G][b#]?)", tail.strip())
        if bm and not head.rstrip().endswith("6"):
            text = head.strip()
            bass = "/" + bm.group(1)
    m = re.match(r"^([A-G][b#]?)(.*)$", text)
    if not m:
        return "n"
    root, q = m.group(1), m.group(2).strip()
    q_low = q.lower()
    if q_low in {"", "maj"}:
        iq = ""
    elif q_low in {"m", "min", "-"}:
        iq = "-"
    elif q_low in {"m7b5", "min7b5", "-7b5", "ø", "ø7", "h7", "half-dim"}:
        iq = "h7"
    elif q_low in {"dim7", "o7"}:
        iq = "o7"
    elif q_low in {"dim", "o"}:
        iq = "o"
    elif q_low in {"aug", "+"}:
        iq = "+"
    elif q_low in {"aug7", "+7", "7#5"}:
        iq = "7#5"
    elif q_low in {"mmaj7", "minmaj7", "min(maj7)", "m(maj7)", "-^7"}:
        iq = "-^7"
    elif q_low in {"maj7", "ma7", "Δ", "Δ7", "^7"} or q == "M7":
        iq = "^7"
    elif q_low in {"maj9", "ma9", "Δ9", "^9"} or q == "M9":
        iq = "^9"
    elif q_low in {"maj13", "ma13", "Δ13", "^13"} or q == "M13":
        iq = "^13"
    elif q_low in {"6/9", "69"}:
        iq = "69"
    elif q_low in {"m6/9", "min6/9", "-69"}:
        iq = "-69"
    elif q_low in {"7sus4", "7sus"}:
        iq = "7sus"
    elif q_low in {"9sus4", "9sus"}:
        iq = "9sus"
    elif q_low in {"sus4", "sus"}:
        iq = "sus"
    elif q_low == "sus2":
        iq = "2"
    elif q_low == "add9":
        iq = "add9"
    elif q_low.startswith("min"):
        iq = "-" + q[3:]
    elif q_low.startswith("m") and not q_low.startswith("maj"):
        iq = "-" + q[1:]
    else:
        iq = q.replace("maj", "^").replace("Δ", "^").replace("sus4", "sus")
    iq = re.sub(r"[^A-Za-z0-9^+\-#b()]", "", iq)
    return f"{root}{iq}{bass}"


def render_irealpro_url(chart: dict[str, Any]) -> str:
    """Render an iReal Pro import URL (`irealbook://`) with sections, meters, repeats, and chords."""
    from urllib.parse import quote

    project_sections(chart)
    clean_meta = lambda value, fallback: re.sub(r"[=\s]+", " ", str(value or "").strip()).strip() or fallback
    title = clean_meta(chart.get("title"), "Untitled")
    composer = clean_meta(chart.get("composer") or chart.get("artist"), "ChordPilot")
    style = clean_meta(chart.get("style"), "Medium Swing")
    raw_key = str(chart.get("key") or "C").strip().replace("♭", "b").replace("♯", "#")
    key_m = re.match(r"^([A-G][b#]?)(m|min)?", raw_key, re.IGNORECASE)
    key = (key_m.group(1) + ("-" if key_m.group(2) else "")) if key_m else "C"

    bars = _chart_bars(chart)
    tokens: list[str] = []
    last_meter = None
    last_section = None
    for idx, bar in enumerate(bars):
        beats, beat_type, _ = export_bar_meter(chart, bar)
        meter = f"{beats}/{beat_type}"
        section_name = str(bar.get("section") or "").strip()
        section_id = bar.get("section_id") or section_name
        is_new_section = bool(section_name) and section_id != last_section
        if is_new_section:
            if tokens and not tokens[-1].endswith(("}", "]")):
                tokens.append("]")
            code = _IREAL_SECTION_CODES.get(section_name.lower(), "*A")
            tokens.append(code)
            last_section = section_id
        if meter != last_meter:
            tokens.append(_IREAL_TIME_SIGS.get(meter, "T44"))
            last_meter = meter

        if bar.get("repeat_start"):
            tokens.append("{")
        elif idx == 0 or is_new_section:
            tokens.append("[")
        else:
            tokens.append("|")

        if has_valid_stored_events(chart, idx):
            chords = [_ireal_chord_token(ev.get("chord")) for ev in bar_chord_events(chart, idx)]
        else:
            chords = [_ireal_chord_token(bar.get("chord"))]
        chords = chords[:4] or ["n"]
        tokens.append(" ".join(chords) + " ")

        if export_repeat_count(bar.get("repeat_end")) > 0:
            tokens.append("}")
        elif idx == len(bars) - 1:
            tokens.append("Z")

    body = "".join(tokens) or "[T44n Z"
    payload = f"{title}={composer}={style}={key}=n={body}"
    return "irealbook://" + quote(payload, safe="=*/|[]{}^+-#() ")


def render_irealpro_html(chart: dict[str, Any]) -> str:
    """Wrap the iReal Pro URL in a standard .html import file recognized by iReal Pro."""
    import html as html_lib

    title = str(chart.get("title") or "Untitled").strip() or "Untitled"
    url = render_irealpro_url(chart)
    safe_title = html_lib.escape(title)
    safe_url = html_lib.escape(url, quote=True)
    return (
        "<!DOCTYPE html>\n"
        '<html lang="en">\n'
        "<head>\n"
        '  <meta charset="utf-8">\n'
        f"  <title>{safe_title} — iReal Pro</title>\n"
        "</head>\n"
        "<body>\n"
        f'  <p><a href="{safe_url}">{safe_title}</a></p>\n'
        "</body>\n"
        "</html>\n"
    )

def write_csv(chart: dict[str, Any], destination: Path) -> None:
    project_sections(chart)
    bars = _chart_bars(chart)
    has_timed_events = any(has_valid_stored_events(chart, index) for index, _ in enumerate(bars))
    fields = ["number", "section", "chord", "lyrics", "start"]
    if has_timed_events:
        fields.append("end")
    fields.extend(["repeat_start", "repeat_end", "notes", "confidence"])
    with destination.open("w", newline="", encoding="utf8", errors="backslashreplace") as handle:
        writer = csv.DictWriter(
            handle,
            fieldnames=fields,
        )
        writer.writeheader()
        for index, bar in enumerate(bars):
            base_row = {key: bar.get(key, "") for key in writer.fieldnames}
            base_row["repeat_end"] = export_repeat_count(bar.get("repeat_end")) or ""
            if not has_timed_events:
                writer.writerow(base_row)
                continue
            events = bar_chord_events(chart, index)
            timed = has_valid_stored_events(chart, index)
            for event in (events if timed else [{"chord": bar.get("chord", ""), "start": bar.get("start", ""), "end": "", "confidence": bar.get("confidence", "")} ]):
                row = dict(base_row)
                row.update({"chord": event["chord"], "start": event["start"], "end": event["end"], "confidence": event.get("confidence", "")})
                writer.writerow(row)

def _xml_text(value: Any) -> str:
    return re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]", "", str(value if value is not None else ""))


def _render_chord_musicxml(chart: dict[str, Any]) -> str:
    project_sections(chart)
    score = ET.Element("score-partwise", version="3.1")
    movement = ET.SubElement(score, "movement-title")
    movement.text = _xml_text(chart.get("title", "Untitled"))

    part_list = ET.SubElement(score, "part-list")
    score_part = ET.SubElement(part_list, "score-part", id="P1")
    part_name = ET.SubElement(score_part, "part-name")
    part_name.text = "Chord Chart"

    part = ET.SubElement(score, "part", id="P1")
    previous_meter = None
    bars = _chart_bars(chart)

    for index, bar in enumerate(bars, start=1):
        measure = ET.SubElement(part, "measure", number=_xml_text(bar.get("number", index)) or str(index))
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
                chart_key = _export_key(chart.get("key", "C"))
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
                    and 4 <= tempo <= 1000):
                # Nominal written tempo, consistent with MIDI's quarter BPM.
                # Do not invent a beat unit for ambiguous compound-meter pulses.
                value = str(tempo)
                direction = ET.SubElement(measure, "direction", placement="above")
                mark = ET.SubElement(ET.SubElement(direction, "direction-type"), "metronome")
                ET.SubElement(mark, "beat-unit").text = "quarter"
                ET.SubElement(mark, "per-minute").text = value
                ET.SubElement(direction, "sound", tempo=value)

        previous = bars[index-2] if index > 1 else {}
        if bar.get('section') and (bar.get('section_id') or bar['section']) != (previous.get('section_id') or previous.get('section')):
            direction = ET.SubElement(measure, 'direction', placement='above')
            ET.SubElement(ET.SubElement(direction, 'direction-type'), 'rehearsal').text = _xml_text(bar['section'])
        events = bar_chord_events(chart, index - 1)
        quarter_notes = measure_beats * 4 / beat_type
        measure_ticks = round(quarter_notes * 96)
        for event in events:
            harmony = chord_to_harmony(event["chord"], chart.get("key", ""))
            offset = round(event_offset_quarters(
                chart, float(bar.get("start", 0) or 0), float(event["start"]), beat_type,
                bar_end=chart_bar_end(chart, index-1), measure_beats=measure_beats) * 96)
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
            ET.SubElement(direction_type, "words").text = _xml_text(bar.get("lyrics", ""))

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

        repeat_count = export_repeat_count(bar.get("repeat_end"))
        if repeat_count:
            barline = ET.SubElement(measure, "barline", location="right")
            ET.SubElement(barline, "bar-style").text = "light-heavy"
            ET.SubElement(barline, "repeat", direction="backward", times=str(repeat_count))

    ET.indent(score, space="  ")
    return "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n" + ET.tostring(score, encoding="unicode")


# New score modes project only existing note detections onto the written bar
# clock. Chord-only output above remains the byte-compatible legacy export.
_SCORE_DIVISIONS = 96
_SCORE_TYPES = [(1152, "breve", 1), (768, "breve", 0), (576, "whole", 1),
                (384, "whole", 0), (288, "half", 1), (192, "half", 0),
                (144, "quarter", 1), (96, "quarter", 0), (72, "eighth", 1),
                (48, "eighth", 0), (36, "16th", 1), (24, "16th", 0),
                (18, "32nd", 1), (12, "32nd", 0), (6, "64th", 0), (3, "128th", 0)]
_SCORE_DRUMS = {
    "kick": (36, "Bass Drum", "F", 4, None),
    "snare": (38, "Snare Drum", "C", 5, None),
    "hihat": (42, "Closed Hi-Hat", "G", 5, "x"),
    "tom": (47, "Tom", "E", 5, None),
    "cymbal": (49, "Crash Cymbal", "A", 5, "x"),
}


def _score_number(value):
    try:
        return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)
    except OverflowError:
        return False


def _score_events(section):
    if isinstance(section, dict) and section.get("ok") and not section.get("stale") and isinstance(section.get("events"), list):
        return section["events"]
    return []


def _score_clock(chart, bars, grid_ticks=24):
    """One written clock shared between parts; sixteenth grid, finer for small meters."""
    from bisect import bisect_right
    starts, ends, offsets, lengths, grids = [], [], [], [], []
    cursor = 0
    for index, bar in enumerate(bars):
        _, denominator, count = export_bar_meter(chart, bar)
        length = count * 4 * _SCORE_DIVISIONS // denominator
        start = bar.get("start", 0)
        if not _score_number(start) or start < 0 or (starts and start <= starts[-1]):
            raise ValueError("MusicXML score requires increasing finite bar starts.")
        end = bars[index + 1].get("start") if index + 1 < len(bars) else chart.get("duration")
        if not _score_number(end) or end <= start:
            if index + 1 < len(bars):
                raise ValueError("MusicXML score requires increasing finite bar starts.")
            end = start + length / _SCORE_DIVISIONS * 60 / _timing_tempo(chart)
        starts.append(start); ends.append(end); offsets.append(cursor); lengths.append(length)
        grids.append(min(grid_ticks, 4 * _SCORE_DIVISIONS // denominator))
        cursor += length
    def tick(time, onset=False):
        if not starts or time <= starts[0]:
            return 0
        if time >= ends[-1]:
            return cursor
        index = min(len(starts) - 1, bisect_right(starts, time) - 1)
        _, denominator, count = export_bar_meter(chart, bars[index])
        relative = event_offset_quarters(chart, starts[index], time, denominator,
                                         bar_end=ends[index], measure_beats=count) * _SCORE_DIVISIONS
        grid = grids[index]
        rounded = round(relative / grid) * grid
        # An in-bar attack at the very end still belongs to its source bar.
        return offsets[index] + max(0, min(lengths[index] - grid if onset else lengths[index], rounded))
    return starts, ends, offsets, lengths, grids, tick


def _score_spans(events, clock, bass=False, semitones=0, finer_clocks=(), diagnostics=None):
    """Merge only explicit bar pieces of a common detected bass attack."""
    starts, ends, offsets, lengths, grids, tick = clock
    if not starts:
        return []
    by_pitch = {}
    for event in events:
        if not isinstance(event, dict):
            continue
        left, right, pitch = event.get("start"), event.get("end"), event.get("midi")
        if (not _score_number(left) or not _score_number(right) or left < 0 or right <= left
                or type(pitch) is not int or not 0 <= pitch <= 127
                or not 12 <= pitch + semitones <= 127
                or right <= starts[0] or left >= ends[-1]):
            continue
        pitch += semitones
        attack = event.get("attack_start")
        by_pitch.setdefault(pitch, set()).add((left, right, attack if bass and _score_number(attack) else None))
    result = []
    def written_span(row, written_clock):
        _, _, local_offsets, local_lengths, local_grids, local_tick = written_clock
        left,right,_=row
        a,b=local_tick(left, onset=True), local_tick(right)
        if b<=a:
            # Do not erase a short detected attack. Choose the local grid,
            # not an unrelated later measure's subdivision.
            from bisect import bisect_right
            index=max(0,bisect_right(local_offsets,a)-1)
            b=min(local_offsets[index]+local_lengths[index],a+local_grids[index])
        return [a,b]

    for pitch, rows in by_pitch.items():
        merged = []
        for left, right, attack in sorted(rows, key=lambda r: (r[0], r[1], -1 if r[2] is None else r[2])):
            if merged and (left == merged[-1][0] or (attack is not None and attack == merged[-1][2] and left <= merged[-1][1] + .001)):
                merged[-1][1] = max(merged[-1][1], right)
            else:
                # Same-pitch overlaps are separate attacks, not automatic ties.
                if merged and left < merged[-1][1]:
                    merged[-1][1] = left
                merged.append([left, right, attack])
        written=[written_span(row,clock) for row in merged]
        # Separate attacks of the same pitch must not turn into simultaneous
        # duplicate voices merely because their written sixteenth slots
        # coincide. Refine only the colliding events, keeping all unrelated
        # notation on its ordinary grid.
        for fine in finer_clocks:
            conflicts={i for j in range(1,len(written)) if written[j-1][1]>written[j][0]
                       for i in (j-1,j)}
            if not conflicts:break
            for i in conflicts:written[i]=written_span(merged[i],fine)
        clean=[]
        for a,b in written:
            if b<=a:continue
            if clean and a<=clean[-1][0]:
                # Distinct source attacks can remain indistinguishable even
                # on the finest written grid. Retain one written pitch and
                # record the limitation; native events/MIDI stay untouched.
                clean[-1][1]=max(clean[-1][1],b)
                if diagnostics is not None:diagnostics["collapsed"]=diagnostics.get("collapsed",0)+1
                continue
            if clean and a<clean[-1][1]:
                clean[-1][1]=a
            clean.append([a,b])
        result.extend((a,b,pitch) for a,b in clean)
    return sorted(result)


def _score_voice_spans(spans):
    """Group simultaneous identical-interval pitches as chords; split staggered overlaps into voices."""
    grouped = {}
    for left, right, pitch in spans:
        grouped.setdefault((left, right), []).append(pitch)
    voices = []
    for (left, right), pitches in sorted(grouped.items()):
        row = (left, right, tuple(sorted(pitches)))
        for voice in voices:
            if voice[-1][1] <= left:
                voice.append(row)
                break
        else:
            voices.append([row])
    return voices


def _score_pitch(note, midi, fifths):
    names = (["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"] if fifths < 0
             else ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"] if fifths > 0
             else PITCH_NAMES)
    pc = midi % 12
    octave = midi // 12 - 1
    if fifths <= -6 and pc == 11:
        name, octave = "Cb", (midi + 1) // 12 - 1
    elif fifths <= -7 and pc == 4:
        name = "Fb"
    elif fifths >= 6 and pc == 5:
        name = "E#"
    elif fifths >= 7 and pc == 0:
        name, octave = "B#", (midi - 1) // 12 - 1
    else:
        name = names[pc]
    pitch = ET.SubElement(note, "pitch")
    ET.SubElement(pitch, "step").text = name[0]
    if len(name) > 1:
        ET.SubElement(pitch, "alter").text = "1" if name[1] == "#" else "-1"
    ET.SubElement(pitch, "octave").text = str(octave)


def _score_note_duration(measure, length, voice, *, midi=None, midis=None, fifths=0, tie_in=False, tie_out=False,
                         drum=None, chord=False, measure_rest=False, staff=None):
    # Every duration is in 96th-quarter divisions and all written pieces are
    # conventional note/rest types. Split non-simple lengths with ties.
    pieces = []
    remaining = length
    while remaining:
        match = next((item for item in _SCORE_TYPES if item[0] <= remaining), None)
        if match is None:
            raise ValueError("MusicXML score duration is outside its written grid.")
        pieces.append(match); remaining -= match[0]
    if measure_rest:
        pieces = [(length, None, 0)]
    pitches = tuple(midis) if midis is not None else ((midi,) if midi is not None else (None,))
    for index, (duration, kind, dots) in enumerate(pieces):
        for pitch_index, pitch_midi in enumerate(pitches):
            note = ET.SubElement(measure, "note")
            if chord or pitch_index > 0:
                ET.SubElement(note, "chord")
            if drum is not None:
                _, _, step, octave, _ = _SCORE_DRUMS[drum]
                unpitched = ET.SubElement(note, "unpitched")
                ET.SubElement(unpitched, "display-step").text = step
                ET.SubElement(unpitched, "display-octave").text = str(octave)
            elif pitch_midi is not None:
                _score_pitch(note, pitch_midi, fifths)
            else:
                ET.SubElement(note, "rest", {"measure": "yes"} if measure_rest else {})
            ET.SubElement(note, "duration").text = str(duration)
            ties = []
            if pitch_midi is not None:
                if tie_in or index > 0: ties.append("stop")
                if tie_out or index < len(pieces) - 1: ties.append("start")
            for tie in ties:
                ET.SubElement(note, "tie", type=tie)
            if drum is not None:
                ET.SubElement(note, "instrument", id=f"P3-I{_SCORE_DRUMS[drum][0]}")
            ET.SubElement(note, "voice").text = str(voice)
            if kind:
                ET.SubElement(note, "type").text = kind
            for _ in range(dots):
                ET.SubElement(note, "dot")
            if drum is not None and _SCORE_DRUMS[drum][4]:
                ET.SubElement(note, "notehead").text = _SCORE_DRUMS[drum][4]
            if staff is not None:
                ET.SubElement(note, "staff").text = str(staff)
            if ties:
                notation = ET.SubElement(note, "notations")
                for tie in ties:
                    ET.SubElement(notation, "tied", type=tie)


def _score_pitched_measure(measure, voices, start, length, fifths, meter):
    end = start + length
    active = [[row for row in voice if row[0] < end and row[1] > start] for voice in voices]
    present = [(i + 1, rows) for i, rows in enumerate(active) if rows]
    # Common score editors implement at most four independent voices on a
    # single staff. More than four is legal XML, but native MuseScore drops
    # those voices silently. Add a staff only for genuine polyphonic overflow,
    # retaining each source voice's identity and all ties across measures.
    staff_count = max(1, (len(voices) + 3) // 4)
    if staff_count > 1:
        attributes = measure.find("attributes")
        clef = attributes.find("clef") if attributes is not None else None
        if clef is not None:
            import copy
            attributes.insert(list(attributes).index(clef), ET.Element("staves"))
            attributes.find("staves").text = str(staff_count)
            clef.set("number", "1")
            for staff in range(2, staff_count + 1):
                other = copy.deepcopy(clef)
                other.set("number", str(staff))
                attributes.append(other)
        # A wholly resting staff still needs its own measure rest and clock.
        for staff in range(staff_count):
            if not any((voice - 1) // 4 == staff for voice, _ in present):
                present.append((staff * 4 + 1, []))
        present.sort()
    if not present:
        _score_note_duration(measure, length, 1, measure_rest=measure.get("implicit") != "yes")
        return
    for i, (voice, rows) in enumerate(present):
        if i:
            ET.SubElement(ET.SubElement(measure, "backup"), "duration").text = str(length)
        staff = (voice - 1) // 4 + 1 if staff_count > 1 else None
        if not rows:
            _score_note_duration(measure, length, voice, measure_rest=measure.get("implicit") != "yes", staff=staff)
            continue
        cursor = start
        for left, right, midis in rows:
            a, b = max(start, left), min(end, right)
            if a > cursor:
                _score_note_duration(measure, a - cursor, voice, staff=staff)
            # In full 4/4, a syncopation beginning inside the first half
            # should expose beat three instead of hiding it in a long note.
            # Preserve downbeat durations, other meters, and source attacks.
            middle = start + 2 * _SCORE_DIVISIONS
            if meter == (4, 4, 4) and start < a < middle < b:
                _score_note_duration(measure, middle - a, voice, midis=midis, fifths=fifths,
                                     tie_in=left < start, tie_out=True, staff=staff)
                _score_note_duration(measure, b - middle, voice, midis=midis, fifths=fifths,
                                     tie_in=True, tie_out=right > end, staff=staff)
            else:
                _score_note_duration(measure, b - a, voice, midis=midis, fifths=fifths,
                                     tie_in=left < start, tie_out=right > end, staff=staff)
            cursor = b
        if cursor < end:
            _score_note_duration(measure, end - cursor, voice, staff=staff)


def _score_drum_hits(events, clock):
    starts, ends, offsets, lengths, grids, tick = clock
    hits = {}
    if not starts:
        return hits
    for event in events:
        if not isinstance(event, dict):
            continue
        time, instrument = event.get("time"), event.get("instrument")
        if _score_number(time) and starts[0] <= time < ends[-1] and isinstance(instrument, str) and instrument in _SCORE_DRUMS:
            hits.setdefault(tick(time, onset=True), set()).add(instrument)
    return hits


def _score_drum_measure(measure, hits, start, length):
    end = start + length
    selected = [(time, instruments) for time, instruments in sorted(hits.items()) if start <= time < end]
    if not selected:
        _score_note_duration(measure, length, 1, measure_rest=measure.get("implicit") != "yes")
        return
    cursor = start
    for hit_index, (time, instruments) in enumerate(selected):
        if time > cursor:
            _score_note_duration(measure, time - cursor, 1)
        next_time = selected[hit_index + 1][0] if hit_index + 1 < len(selected) else end
        # Let drum hits span up to a clean beat value (max quarter note) rather
        # than cluttering 8th-note grooves with 16th rests after every hit.
        rel = time - start
        next_beat = start + ((rel // _SCORE_DIVISIONS) + 1) * _SCORE_DIVISIONS
        max_span = min(_SCORE_DIVISIONS, next_time - time, next_beat - time, end - time)
        duration = next((d for d, _, _ in _SCORE_TYPES if d <= max_span), max_span)
        for index, instrument in enumerate(sorted(instruments, key=lambda key: _SCORE_DRUMS[key][0])):
            _score_note_duration(measure, duration, 1, drum=instrument, chord=index > 0)
        cursor = time + duration
    if cursor < end:
        _score_note_duration(measure, end - cursor, 1)


def render_musicxml(chart: dict[str, Any], musicxml_mode: str = "chords") -> str:
    if musicxml_mode not in ("chords", "lead-sheet", "full-score"):
        raise ValueError("Invalid musicxml mode.")
    legacy = _render_chord_musicxml(chart)
    if musicxml_mode == "chords":
        return legacy
    import copy
    score = ET.fromstring(legacy)
    part_list = score.find("part-list")
    part_list.find("score-part/part-name").text = "Lead Sheet"
    lead = score.find("part")
    measures = lead.findall("measure")
    bars = _chart_bars(chart)
    clock = _score_clock(chart, bars)
    _, _, offsets, lengths, _, _ = clock
    fifths = key_to_fifths(_export_key(chart.get("key", "C")))
    # Chord labels and key are written in the currently selected key. Match
    # the displayed bass/melody notation while leaving native MIDI and source events intact.
    shift = chart.get("key_offset", 0)
    semitones = int(shift) if _score_number(shift) and -127 <= shift <= 127 and int(shift) == shift else 0
    finer_clocks=tuple(_score_clock(chart,bars,grid_ticks=grid) for grid in (12,6,3))
    quantization={}
    melody = _score_voice_spans(_score_spans(_score_events(chart.get("melody")), clock, semitones=semitones,
                                            finer_clocks=finer_clocks,diagnostics=quantization))
    # Preserve reusable written metadata before replacing the placeholder rests.
    templates = [copy.deepcopy(measure) for measure in measures]
    for i, measure in enumerate(measures):
        # MuseScore treats <function> as Roman numeral analysis below the
        # staff even with placement="above". For kind=none, an invisible
        # root-step keeps N.C. in the chord row without sounding a root.
        for harmony in measure.findall("harmony"):
            function = harmony.find("function")
            if function is not None and harmony.findtext("kind") == "none":
                harmony.remove(function)
                root = ET.Element("root")
                ET.SubElement(root, "root-step", text="").text = "C"
                harmony.insert(0, root)
                harmony.set("placement", "above")
        original = measure.find("note")
        measure.remove(original)
        right = measure.find("barline[@location='right']")
        if right is not None: measure.remove(right)
        _score_pitched_measure(measure, melody, offsets[i], lengths[i], fifths, export_bar_meter(chart, bars[i]))
        if right is not None: measure.append(right)
    if musicxml_mode == "full-score":
        bass = _score_voice_spans(_score_spans(
            [event for bar in bars for event in (bar.get("bass_events") if isinstance(bar.get("bass_events"), list) else [])],
            clock, bass=True, semitones=semitones,finer_clocks=finer_clocks,diagnostics=quantization))
        drum_clock = _score_clock(chart, bars, grid_ticks=12)
        drums = _score_drum_hits(_score_events(chart.get("drums")), drum_clock)
        for pid, name, sign, line in (("P2", "Bass", "F", "4"), ("P3", "Drums", "percussion", None)):
            score_part = ET.SubElement(part_list, "score-part", id=pid)
            ET.SubElement(score_part, "part-name").text = name
            if pid == "P3":
                for _, (midi, instrument_name, *_) in _SCORE_DRUMS.items():
                    instrument = ET.SubElement(score_part, "score-instrument", id=f"P3-I{midi}")
                    ET.SubElement(instrument, "instrument-name").text = instrument_name
                for midi, *_ in _SCORE_DRUMS.values():
                    instrument = ET.SubElement(score_part, "midi-instrument", id=f"P3-I{midi}")
                    ET.SubElement(instrument, "midi-channel").text = "10"
                    ET.SubElement(instrument, "midi-unpitched").text = str(midi + 1)
            part = ET.SubElement(score, "part", id=pid)
            for i, template in enumerate(templates):
                measure = ET.SubElement(part, "measure", dict(template.attrib))
                for node in template:
                    if node.tag == "attributes" or (node.tag == "barline" and node.get("location") == "left"):
                        measure.append(copy.deepcopy(node))
                attributes = measure.find("attributes")
                if attributes is not None and i == 0:
                    clef = attributes.find("clef")
                    clef.find("sign").text = sign
                    if line is None:
                        clef.remove(clef.find("line"))
                        attributes.remove(attributes.find("key"))
                    else:
                        clef.find("line").text = line
                if pid == "P2":
                    _score_pitched_measure(measure, bass, offsets[i], lengths[i], fifths, export_bar_meter(chart, bars[i]))
                else:
                    _score_drum_measure(measure, drums, offsets[i], lengths[i])
                right = template.find("barline[@location='right']")
                if right is not None:
                    measure.append(copy.deepcopy(right))
    if quantization.get("collapsed"):
        identification=ET.Element("identification")
        score.insert(list(score).index(part_list),identification)
        field=ET.SubElement(ET.SubElement(identification,"miscellaneous"),"miscellaneous-field",
                            name="ChordPilot written quantization")
        field.text=(f'{quantization["collapsed"]} same-pitch reattack(s) could not be separated at '
                    '128th-note written resolution; source events and MIDI are unchanged.')
    ET.indent(score, space="  ")
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(score, encoding="unicode")


def _musicxml_symbol(symbol: str) -> str:
    clean = (symbol or "").strip().replace("♭", "b").replace("♯", "#").replace("−", "-").replace("–", "-")
    # The half-diminished sign already contains the seventh quality.
    clean = re.sub(r"ø7(?=/|$)", "ø", clean)
    return re.sub(r"^([A-Ga-g][#b]?\s*)-(?=M[79](?:/|$))", r"\1m", clean)


def chord_to_harmony(symbol: str, key: str = "") -> ET.Element:
    symbol = symbol if isinstance(symbol, str) else ""
    if symbol.strip().lower() in {"n.c.", "nc", "no chord", "no-chord"}:
        harmony = ET.Element("harmony")
        # MusicXML 3.1 requires a root or function before kind. A no-chord
        # indication has no root; use the empty function rather than add a pitch.
        ET.SubElement(harmony, "function")
        kind = ET.SubElement(harmony, "kind")
        kind.text = "none"
        kind.set("text", _xml_text(symbol or "N.C."))
        return harmony
    display_symbol = _xml_text(symbol or "C")
    symbol = _musicxml_symbol(symbol)
    flats = {"F#": "Gb", "C#": "Db"} if _export_key(key) == "Gb" else {}
    if flats:
        respelled = re.sub(r"^(F#|C#)|(?<=/)(F#|C#)$", lambda match: flats[match[0]], symbol)
        if respelled != symbol:
            display_symbol = _xml_text(respelled)
        symbol = respelled
    candidate = export_candidate(symbol)
    if candidate is None:
        # An unresolved user label is text, not a known harmony. Some notation
        # importers interpret kind=other as a root-only chord or fail on it.
        direction = ET.Element("direction", placement="above")
        ET.SubElement(ET.SubElement(direction, "direction-type"), "words").text = display_symbol
        return direction
    root_name, kind_text = parse_chord_symbol(symbol)
    root_name = flats.get(root_name, root_name)
    harmony = ET.Element("harmony")
    root = ET.SubElement(harmony, "root")
    ET.SubElement(root, "root-step").text = root_name[0]
    if len(root_name) > 1 and root_name[1] in {"#", "b"}:
        ET.SubElement(root, "root-alter").text = "1" if root_name[1] == "#" else "-1"
    kind = ET.SubElement(harmony, "kind")
    kind.text = kind_text
    kind.set("text", display_symbol)
    if candidate["bass"] is not None:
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
        # Readers such as MuseScore interpret kind text as a quality. Using
        # a complete symbol doubles the root on plain extended suspensions and
        # can lose the added seventh on slash chords during round-trip.
        kind.set("text", candidate["quality"])
        for value, alteration in [(7, -1)] + ([(9, 0)] if candidate["quality"] == "9sus4" else []):
            degree = ET.SubElement(harmony, "degree", {"print-object": "no"})
            ET.SubElement(degree, "degree-value").text = str(value)
            ET.SubElement(degree, "degree-alter").text = str(alteration)
            ET.SubElement(degree, "degree-type").text = "add"
    return harmony

def parse_chord_symbol(symbol: str) -> tuple[str, str]:
    symbol = _musicxml_symbol(symbol)
    candidate = export_candidate(symbol)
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
    if not symbol:
        return "C", "major"  # legacy empty-symbol helper
    written = re.match(r"^([A-Ga-g][#b]?)", symbol)
    return (written[1].capitalize() if written else "", "other")


def parse_time_signature(value: str, fallback: tuple[int, int] = (4, 4)) -> tuple[int, int]:
    try:
        beats, beat_type = map(int, str(value).split("/", 1))
        return (beats, beat_type) if 1 <= beats <= 255 and beat_type in (1, 2, 4, 8, 16, 32, 64) else fallback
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

def _export_key(value: Any) -> str:
    """Normalize written key names, without changing recognition or chart data."""
    match = re.fullmatch(r"([A-Ga-g])([#b]?)(?:\s*(m|minor|major))?",
                         str(value or "").strip().replace("♭", "b").replace("♯", "#"), re.IGNORECASE)
    if not match:
        return "C"
    letter, accidental, mode = match.groups()
    key = letter.upper() + accidental.lower() + ("m" if mode == "m" or (mode or "").lower() == "minor" else "")
    aliases = {"D#": "Eb", "G#": "Ab", "A#": "Bb", "E#": "F", "B#": "C", "Fb": "E",
               "Dbm": "C#m", "Gbm": "F#m", "Cbm": "Bm", "Fbm": "Em", "E#m": "Fm", "B#m": "Cm"}
    return aliases.get(key, key)

def key_to_fifths(key: str) -> int:
    key = _export_key(key)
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
