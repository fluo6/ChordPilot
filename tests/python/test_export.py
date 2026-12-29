import csv
import json
import sys
import tempfile
import unittest
from pathlib import Path
from xml.etree import ElementTree as ET

BACKEND = Path(__file__).resolve().parents[2] / "backend"
sys.path.insert(0, str(BACKEND))

from chordpilot_export import (
    bar_chord_events, chord_to_harmony, duration_type, export_chart, key_to_fifths, parse_chord_symbol,
    parse_time_signature, render_musicxml, render_txt, write_csv,
)


CHART = {
    "title": "Test & Tune", "key": "D", "tempo": 90, "time_signature": "3/4",
    "bars": [
        {"number": 1, "section": "Verse", "chord": "C#maj7/G#", "start": 0, "repeat_start": True, "lyrics": "Hello & goodbye", "confidence": 0.8},
        {"number": 2, "section": "Verse", "chord": "Am", "start": 2, "repeat_end": 2},
        {"number": 3, "section": "Chorus", "chord": "Bdim", "start": 4},
    ],
}


class ExportTests(unittest.TestCase):
    def test_effective_structure_overrides_stale_bar_labels_and_retains_same_name_headings(self):
        chart = {'duration': 4, 'bars': [{'number':1,'start':0,'section':'Wrong','chord':'C'},
                                      {'number':2,'start':2,'section':'Wrong','chord':'G'}],
                 'structure': {'version':1,'analysis':{'segments':[]},'manual_segments':[
                     {'id':'v1','start':0,'end':2,'label':'Verse'},
                     {'id':'v2','start':2,'end':4,'label':'Verse'}]}}
        self.assertEqual(render_txt(chart).count('[Verse]'), 2)
        xml = ET.fromstring(render_musicxml(chart))
        self.assertEqual([x.text for x in xml.findall('.//rehearsal')], ['Verse','Verse'])

    def test_musicxml_preserves_nominal_chart_tempo_on_first_measure_only(self):
        # ChordPilot MIDI treats the saved nominal tempo as quarter BPM when
        # the beat grid is ambiguous. Do not derive a new pulse from 6/8.
        chart = {**CHART, "tempo": 93.5, "time_signature": "6/8"}
        measures = ET.fromstring(render_musicxml(chart)).findall("./part/measure")
        self.assertEqual(measures[0].findtext("direction/direction-type/metronome/beat-unit"), "quarter")
        self.assertEqual(measures[0].findtext("direction/direction-type/metronome/per-minute"), "93.5")
        self.assertEqual(measures[0].find("direction/sound").get("tempo"), "93.5")
        self.assertTrue(all(m.find("direction/sound") is None for m in measures[1:]))
        for invalid in [None, True, -1, float("nan")]:
            root = ET.fromstring(render_musicxml({**chart, "tempo": invalid}))
            self.assertIsNone(root.find(".//metronome"))
            self.assertIsNone(root.find(".//sound"))

    def test_pickup_keeps_short_duration_before_full_measure(self):
        chart={'time_signature':'4/4','duration':3,'beat_times':[0,.5,1,1.5,2,2.5],
               'bars':[{'start':0,'pickup_beats':2,'chord':'C'},{'start':1,'chord':'G'}]}
        measures=ET.fromstring(render_musicxml(chart)).findall('./part/measure')
        self.assertEqual(measures[0].get('implicit'),'yes')
        self.assertEqual(measures[0].findtext('note/duration'),'192')
        self.assertEqual(measures[1].findtext('note/duration'),'384')
        chart['bars'][0]['pickup_beats']=3
        pickup=ET.fromstring(render_musicxml(chart)).find('./part/measure')
        self.assertEqual(pickup.findtext('note/duration'),'288')
        self.assertEqual(pickup.findtext('note/type'),'half')
        self.assertIsNotNone(pickup.find('note/dot'))

    def test_musicxml_late_in_bar_event_stays_inside_written_measure(self):
        chart = {"key": "C", "tempo": 107, "time_signature": "4/4",
                 "duration": 2.2533333333333333,
                 "beat_times": [0, .56, 1.12, 1.68],
                 "bars": [{"number": 1, "start": 0, "chord": "C", "chord_events": [
                     {"start": 0, "end": .56, "chord": "C"},
                     {"start": .56, "end": 2.253, "chord": "G"},
                     {"start": 2.253, "end": 2.2533333333333333, "chord": "N.C."}]}]}
        events = [dict(e) for e in chart["bars"][0]["chord_events"]]
        measure = ET.fromstring(render_musicxml(chart)).find("./part/measure")
        offsets = [int(h.findtext("offset", "0")) for h in measure.findall("harmony")]
        self.assertEqual(offsets, [0, 96, 383])
        self.assertEqual(measure.findtext("note/duration"), "384")
        self.assertEqual(measure.findall("harmony")[-1].findtext("kind"), "none")
        self.assertEqual(chart["bars"][0]["chord_events"], events)

        # A legitimate pickup also has a short written duration.
        chart["bars"][0]["pickup_beats"] = 2
        measure = ET.fromstring(render_musicxml(chart)).find("./part/measure")
        offsets = [int(h.findtext("offset", "0")) for h in measure.findall("harmony")]
        self.assertEqual(offsets, [0, 96, 191])
        self.assertEqual(measure.findtext("note/duration"), "192")

    def test_timed_events_are_preserved_in_text_csv_and_musicxml_with_irregular_beats(self):
        chart = {
            "title": "Timed", "tempo": 120, "time_signature": "7/8",
            "duration": 3.5, "beat_times": [0, .4, 1.1, 1.1, 1.5, 2.0, 2.6, 3.0],
            "bars": [{"number": 1, "start": 0, "section": "Verse", "chord": "C",
                      "lyrics": "line", "repeat_start": True,
                      "chord_events": [
                          {"start": 0, "end": 1.1, "chord": "C"},
                          {"start": 1.1, "end": 2.0, "chord": "N.C."},
                          {"start": 2.0, "end": 3.5, "chord": "G"},
                      ]}]
        }
        self.assertIn("C", render_txt(chart))
        self.assertIn("N.C.", render_txt(chart))
        self.assertIn("G", render_txt(chart))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "events.csv"
            write_csv(chart, path)
            with path.open(newline="", encoding="utf8") as handle:
                rows = list(csv.DictReader(handle))
            self.assertEqual([(row["number"], row["chord"], row["start"], row["end"]) for row in rows], [
                ("1", "C", "0", "1.1"), ("1", "N.C.", "1.1", "2.0"), ("1", "G", "2.0", "3.5")
            ])
        root = ET.fromstring(render_musicxml(chart))
        measure = root.find("./part/measure")
        harmonies = measure.findall("harmony")
        self.assertEqual(len(harmonies), 3)
        self.assertEqual(harmonies[1].findtext("kind"), "none")
        self.assertIsNone(harmonies[1].find("root"))
        self.assertIsNotNone(harmonies[1].find("function"))
        self.assertEqual(harmonies[1].find("kind").get("text"), "N.C.")
        # 1.1s is beat 2 in the measured irregular beat grid: 2 eighth-note beats = 1 quarter.
        divisions = int(measure.findtext("attributes/divisions"))
        self.assertEqual(int(harmonies[1].findtext("offset")), divisions)
        self.assertEqual(int(harmonies[2].findtext("offset")), 2 * divisions)
        self.assertEqual(measure.findtext("attributes/time/beat-type"), "8")

    def test_parse_time_signature(self):
        self.assertEqual(parse_time_signature("7/8"), (7, 8))
        self.assertEqual(parse_time_signature("bad"), (4, 4))
        self.assertEqual(parse_time_signature(None), (4, 4))

    def test_legacy_export_keeps_old_text_and_csv_shape(self):
        self.assertIn("1  C#maj7/G#", render_txt(CHART))
        self.assertNotIn("0:", render_txt(CHART))
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "legacy.csv"
            write_csv(CHART, path)
            with path.open(newline="", encoding="utf8") as handle:
                reader = csv.DictReader(handle)
                self.assertNotIn("end", reader.fieldnames)
                self.assertEqual(len(list(reader)), 3)

    def test_malformed_timed_events_fall_back_to_legacy_bar_export(self):
        chart = {"tempo": 120, "time_signature": "4/4", "duration": 2, "bars": [
            {"number": 1, "start": 0, "chord": "G", "chord_events": [{"start": "bad", "end": None, "chord": "C"}]}
        ]}
        self.assertEqual(bar_chord_events(chart, 0)[0]["chord"], "G")
        self.assertIn("G", render_txt(chart))

    def test_duration_types(self):
        self.assertEqual(duration_type(4), "whole")
        self.assertEqual(duration_type(8), "whole")
        self.assertEqual(duration_type(2), "half")
        self.assertEqual(duration_type(1), "quarter")

    def test_key_fifths_handles_major_minor_and_unknown(self):
        self.assertEqual(key_to_fifths("Cb"), -7)
        self.assertEqual(key_to_fifths("F#m"), 3)
        self.assertEqual(key_to_fifths("C"), 0)
        self.assertEqual(key_to_fifths("H"), 0)

    def test_musicxml_export_preserves_the_key_signature_and_mode(self):
        cases = (
            ("Ebm", "-6", "minor"), ("F#m", "3", "minor"),
            ("Am", "0", "minor"), ("Cm", "-3", "minor"),
            ("A#m", "7", "minor"), ("Abm", "-7", "minor"),
            ("Gb", "-6", "major"), ("F#", "6", "major"),
            ("Eb", "-3", "major"), ("C", "0", "major"),
        )
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "chart.json"
            destination = Path(directory) / "chart.musicxml"
            for key, fifths, mode in cases:
                with self.subTest(key=key):
                    source.write_text(json.dumps({**CHART, "key": key}), encoding="utf8")
                    export_chart(str(source), "musicxml", str(destination))
                    measure = ET.parse(destination).find("./part/measure")
                    self.assertEqual(measure.findtext("attributes/key/fifths"), fifths)
                    self.assertEqual(measure.findtext("attributes/key/mode"), mode)
                    self.assertEqual(measure.findtext("harmony/kind"), "major-seventh")


    def test_g_flat_musicxml_spells_chord_root_and_inversion_without_changing_quality(self):
        chart = {"key": "Gb", "bars": [{"number": 1, "start": 0, "chord": "F#6/9/C#"}]}
        measure = ET.fromstring(render_musicxml(chart)).find("./part/measure")
        self.assertEqual(measure.findtext("attributes/key/fifths"), "-6")
        harmony = measure.find("harmony")
        self.assertEqual(harmony.findtext("root/root-step"), "G")
        self.assertEqual(harmony.findtext("root/root-alter"), "-1")
        self.assertEqual(harmony.findtext("bass/bass-step"), "D")
        self.assertEqual(harmony.findtext("bass/bass-alter"), "-1")
        self.assertEqual(harmony.findtext("degree/degree-value"), "9")
        self.assertEqual(harmony.findtext("kind"), "major-sixth")
        self.assertEqual(chart["bars"][0]["chord"], "F#6/9/C#")

    def test_chord_symbol_quality_parsing(self):
        cases = {
            "C": ("C", "major"), "Db": ("Db", "major"), "Am": ("A", "minor"),
            "C7": ("C", "dominant"), "Cmaj7": ("C", "major-seventh"),
            "Am7": ("A", "minor-seventh"), "Fdim7": ("F", "diminished-seventh"),
            "Caug": ("C", "augmented"), "Dsus4": ("D", "suspended-fourth"),
            "G/B": ("G", "major"), "": ("C", "major"),
        }
        for value, expected in cases.items():
            with self.subTest(value=value):
                self.assertEqual(parse_chord_symbol(value), expected)

    def test_musicxml_respects_accepted_chord_aliases_and_explicit_spelling(self):
        cases = {
            "CM7": ("C", None, "major-seventh", None, None),
            "C-": ("C", None, "minor", None, None),
            "C-7": ("C", None, "minor-seventh", None, None),
            "Cmin9": ("C", None, "minor-ninth", None, None),
            "Co": ("C", None, "diminished", None, None),
            "C°7": ("C", None, "diminished-seventh", None, None),
            "Db6/Ab": ("D", "-1", "major-sixth", "A", "-1"),
            "Gb7/Db": ("G", "-1", "dominant", "D", "-1"),
            "D#maj7/G#": ("D", "1", "major-seventh", "G", "1"),
            "Db6/9/Gb": ("D", "-1", "major-sixth", "G", "-1"),
        }
        for symbol, expected in cases.items():
            with self.subTest(symbol=symbol):
                h = chord_to_harmony(symbol)
                value = tuple(h.findtext(tag) for tag in
                    ("root/root-step", "root/root-alter", "kind", "bass/bass-step", "bass/bass-alter"))
                self.assertEqual(value, expected)
                self.assertEqual(h.find("kind").get("text"), symbol)

        h = chord_to_harmony("C add9")
        self.assertEqual(h.findtext("degree/degree-value"), "9")
        self.assertEqual(h.findtext("degree/degree-type"), "add")

    def test_musicxml_unicode_chart_symbols_preserve_pitch_and_display_text(self):
        cases = {
            "D♭m7/G♭": ("D", "-1", "minor-seventh", "G", "-1"),
            "C−7": ("C", None, "minor-seventh", None, None),
            "Cø7": ("C", None, "half-diminished", None, None),
            "B♭Δ7": ("B", "-1", "major-seventh", None, None),
            "F♯7/A♯": ("F", "1", "dominant", "A", "1"),
            "Cø7 ": ("C", None, "half-diminished", None, None),
            "C–7": ("C", None, "minor-seventh", None, None),
            "C-M7": ("C", None, "major-minor", None, None),
        }
        for symbol, expected in cases.items():
            with self.subTest(symbol=symbol):
                h = chord_to_harmony(symbol)
                self.assertEqual(tuple(h.findtext(tag) for tag in
                    ("root/root-step", "root/root-alter", "kind", "bass/bass-step", "bass/bass-alter")), expected)
                self.assertEqual(h.find("kind").get("text"), symbol)

    def test_musicxml_and_midi_preserve_uncommon_written_enharmonics(self):
        from chordpilot_export_symbols import export_candidate
        from chordpilot_midi import _accompaniment
        for written, canonical, spelling in [
            ("E♯7/B♯", "F7/C", ("E","1","B","1")),
            ("C♭M7/F♭", "Bmaj7/E", ("C","-1","F","-1")),
            ("fbm7/cb", "Em7/B", ("F","-1","C","-1")),
        ]:
            with self.subTest(written=written):
                self.assertEqual(export_candidate(written), export_candidate(canonical))
                h=chord_to_harmony(written)
                self.assertEqual(h.tag, "harmony")
                self.assertEqual(tuple(h.findtext(k) for k in
                    ("root/root-step","root/root-alter","bass/bass-step","bass/bass-alter")),spelling)
                self.assertTrue(_accompaniment([{"start":0,"end":2,"chord":written}]))
                self.assertEqual(_accompaniment([{"start":0,"end":2,"chord":written}]),
                                 _accompaniment([{"start":0,"end":2,"chord":canonical}]))

    def test_harmony_contains_root_and_accidental(self):
        harmony = chord_to_harmony("C#7")
        self.assertEqual(harmony.findtext("root/root-step"), "C")
        self.assertEqual(harmony.findtext("root/root-alter"), "1")
        self.assertEqual(harmony.findtext("kind"), "dominant")
        self.assertEqual(harmony.find("kind").attrib["text"], "C#7")

    def test_text_render_groups_sections_repeats_and_lyrics(self):
        text = render_txt(CHART)
        self.assertTrue(text.startswith("Test & Tune\nKey: D  Tempo: 90  Time: 3/4"))
        self.assertIn("[Verse]", text)
        self.assertIn("[Chorus]", text)
        self.assertIn("|:", text)
        self.assertIn("x2", text)
        self.assertIn("Hello & goodbye", text)

    def test_csv_render_has_stable_columns_and_rows(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "chart.csv"
            write_csv(CHART, path)
            with path.open(newline="", encoding="utf8") as handle:
                rows = list(csv.DictReader(handle))
            self.assertEqual(len(rows), 3)
            self.assertEqual(rows[0]["chord"], "C#maj7/G#")
            self.assertEqual(rows[1]["repeat_end"], "2")

    def test_musicxml_is_valid_and_contains_chart_data(self):
        xml = render_musicxml(CHART)
        root = ET.fromstring(xml)
        self.assertEqual(root.tag, "score-partwise")
        self.assertEqual(root.findtext("movement-title"), "Test & Tune")
        measures = root.findall("./part/measure")
        self.assertEqual(len(measures), 3)
        self.assertEqual(measures[0].findtext("attributes/time/beats"), "3")
        self.assertEqual(measures[0].findtext("direction/direction-type/words"), "Hello & goodbye")
        self.assertEqual(measures[1].find("barline/repeat").attrib, {"direction": "backward", "times": "2"})

    def test_musicxml_harmony_pitches_preserve_suspended_and_extended_formulas(self):
        cases = {
            "Csus2": ("suspended-second", []),
            "C11": ("dominant-11th", [(3, 0, "subtract")]),
            "C13": ("dominant-13th", [(11, 0, "subtract")]),
            "Cmaj13": ("major-13th", [(11, 0, "subtract")]),
            "C13#11": ("dominant-13th", [(9, 0, "subtract"), (11, 1, "alter")]),
            "C13b9": ("dominant-13th", [(11, 0, "subtract"), (9, -1, "alter")]),
        }
        for symbol, (kind, degrees) in cases.items():
            with self.subTest(symbol=symbol):
                h = chord_to_harmony(symbol)
                self.assertEqual(h.findtext("kind"), kind)
                self.assertEqual(h.find("kind").get("text"), symbol)
                actual = [(int(d.findtext("degree-value")), int(d.findtext("degree-alter")),
                           d.findtext("degree-type")) for d in h.findall("degree")]
                self.assertEqual(actual, degrees)

    def test_musicxml_extended_suspension_uses_quality_only_and_hidden_formula_degrees(self):
        for symbol, suffix, expected in (("C7sus4", "7sus4", [7]), ("E9sus4", "9sus4", [7, 9])):
            with self.subTest(symbol=symbol):
                h = chord_to_harmony(symbol)
                self.assertEqual(h.find("kind").get("text"), suffix)
                self.assertEqual(h.findtext("kind"), "suspended-fourth")
                self.assertEqual([int(d.findtext("degree-value")) for d in h.findall("degree")], expected)
                self.assertTrue(all(d.get("print-object") == "no" for d in h.findall("degree")))

    def test_musicxml_suspended_slash_quality_does_not_include_root_or_bass(self):
        for symbol, suffix, step, alter, bass_step, bass_alter in (
            ("Eb9sus4/Ab", "9sus4", "E", "-1", "A", "-1"),
            ("C7sus4/F", "7sus4", "C", None, "F", None),
        ):
            with self.subTest(symbol=symbol):
                h = chord_to_harmony(symbol)
                self.assertEqual(h.find("kind").get("text"), suffix)
                self.assertEqual(h.findtext("kind"), "suspended-fourth")
                self.assertEqual(h.findtext("root/root-step"), step)
                self.assertEqual(h.findtext("root/root-alter"), alter)
                self.assertEqual(h.findtext("bass/bass-step"), bass_step)
                self.assertEqual(h.findtext("bass/bass-alter"), bass_alter)
                self.assertEqual(h.findtext("degree/degree-value"), "7")
                self.assertEqual(h.findtext("degree/degree-alter"), "-1")

    def test_invalid_repeat_counts_are_not_exported_as_play_directions(self):
        for value in (-1, 2.5, "NaN", "0x10", True, [2], float("inf"), 0, ""):
            with self.subTest(value=value):
                chart = {"bars": [{"number": 1, "start": 0, "chord": "C", "repeat_end": value}], "duration": 2}
                self.assertIsNone(ET.fromstring(render_musicxml(chart)).find(".//repeat"))
                self.assertNotIn(" x", render_txt(chart))
                self.assertEqual(chart["bars"][0]["repeat_end"], value)
        for value in (2, "2", " 4 ", 2.0):
            chart = {"bars": [{"number": 1, "start": 0, "chord": "C", "repeat_end": value}], "duration": 2}
            self.assertEqual(ET.fromstring(render_musicxml(chart)).find(".//repeat").get("times"), str(int(value)))
            self.assertIn(f" x{int(value)}", render_txt(chart))

    def test_csv_repeat_count_matches_text_and_musicxml_without_mutating_chart(self):
        chart = {"duration": 4, "bars": [
            {"number": 1, "start": 0, "chord": "C", "repeat_end": 2.5},
            {"number": 2, "start": 2, "chord": "G", "repeat_end": " 4 "},
        ]}
        for timed in (False, True):
            if timed:
                chart["bars"][0]["chord_events"] = [{"start": 0, "end": 1, "chord": "C"}, {"start": 1, "end": 2, "chord": "F"}]
            with tempfile.TemporaryDirectory() as directory:
                path = Path(directory) / "chart.csv"
                write_csv(chart, path)
                with path.open(newline="", encoding="utf8") as handle:
                    rows = list(csv.DictReader(handle))
                self.assertEqual([r["repeat_end"] for r in rows if r["number"] == "1"], [""] * (2 if timed else 1))
                self.assertEqual(rows[-1]["repeat_end"], "4")
            self.assertEqual(chart["bars"][0]["repeat_end"], 2.5)

    def test_musicxml_repeat_start_precedes_notes_on_left_boundary(self):
        measure = ET.fromstring(render_musicxml(CHART)).find("./part/measure")
        barline = measure.find("barline")
        self.assertEqual(barline.get("location"), "left")
        self.assertEqual(barline.find("repeat").attrib, {"direction": "forward"})
        self.assertLess(list(measure).index(barline), list(measure).index(measure.find("note")))

    def test_musicxml_single_bar_repeat_preserves_both_boundaries_and_count(self):
        chart = {"title":"One bar","tempo":120,"duration":2,"time_signature":"4/4",
                 "bars":[{"number":1,"start":0,"chord":"Cm7","repeat_start":True,"repeat_end":4}]}
        measure = ET.fromstring(render_musicxml(chart)).find("./part/measure")
        self.assertEqual([(b.get("location"),b.find("repeat").get("direction"),b.find("repeat").get("times"))
                          for b in measure.findall("barline")], [("left","forward",None),("right","backward","4")])
        self.assertEqual(measure.findtext("note/duration"),"384")
        self.assertEqual(measure[-1].tag,"barline")

    def test_musicxml_preserves_bar_meters_pickup_and_denominator_specific_offsets(self):
        chart = {"time_signature": "4/4", "tempo": 120, "duration": 12,
                 "beat_times": [n / 2 for n in range(24)],
                 "bars": [
                     {"start": 0, "pickup_beats": 2, "chord": "Gb"},
                     {"start": 1, "chord": "Ebm"},
                     {"start": 3, "time_signature": "2/4", "chord": "Abm7"},
                     {"start": 4, "time_signature": "6/8", "chord": "Db7",
                      "chord_events": [
                          {"start": 4, "end": 4.5, "chord": "Db7"},
                          {"start": 4.5, "end": 7, "chord": "Gbmaj7"},
                      ]},
                     {"start": 7, "time_signature": "6/8", "chord": "Bbm"},
                     {"start": 10, "chord": "Gb"},
                 ]}
        measures = ET.fromstring(render_musicxml(chart)).findall("./part/measure")
        self.assertEqual([(m.findtext("attributes/time/beats"), m.findtext("attributes/time/beat-type"))
                          for m in measures],
                         [("4", "4"), (None, None), ("2", "4"), ("6", "8"), (None, None), ("4", "4")])
        self.assertEqual([m.findtext("note/duration") for m in measures], ["192", "384", "192", "288", "288", "384"])
        self.assertEqual(measures[0].get("implicit"), "yes")
        self.assertIsNone(measures[2].get("implicit"))
        self.assertEqual(measures[3].findall("harmony")[1].findtext("offset"), "48")
        self.assertEqual(measures[3].find("note/rest").get("measure"), "yes")

    def test_musicxml_does_not_collapse_a_short_last_bar_without_duration(self):
        chart = {"key": "Gb", "time_signature": "4/4", "tempo": 120, "bars": [
            {"start": 0, "time_signature": "2/4", "chord": "Abm7", "chord_events": [
                {"start": 0, "end": .5, "chord": "Abm7"},
                {"start": .5, "end": 1, "chord": "Db7"},
            ]},
        ]}
        measure = ET.fromstring(render_musicxml(chart)).find("./part/measure")
        self.assertEqual(len(measure.findall("harmony")), 2)
        self.assertEqual(measure.findtext("attributes/time/beats"), "2")
        self.assertEqual(measure.findtext("note/duration"), "192")

    def test_chart_export_does_not_overwrite_its_input_or_a_linked_recording(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "chart.json"
            source.write_text(json.dumps(CHART), encoding="utf8")
            original = root / "recording.wav"
            original.write_bytes(b"original audio")
            destination = root / "output.txt"
            destination.hardlink_to(original)
            export_chart(str(source), "txt", str(destination))
            self.assertEqual(original.read_bytes(), b"original audio")
            self.assertIn(CHART["title"], destination.read_text(encoding="utf8"))
            with self.assertRaisesRegex(ValueError, "separate"):
                export_chart(str(source), "txt", str(source))
            self.assertEqual(json.loads(source.read_bytes()), CHART)

    def test_export_refuses_known_recording_and_stem_aliases(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "chart.json"
            original = root / "recording.wav"
            stem = root / "bass.wav"
            original.write_bytes(b"original audio")
            stem.write_bytes(b"original bass")
            source.write_text(json.dumps({**CHART, "source_path": str(original),
                "stems": {"extra_stems": [{"name": "bass", "path": str(stem)}]}}), encoding="utf8")
            alias = root / "alias.csv"
            alias.hardlink_to(stem)
            for destination in (original, stem, alias):
                with self.assertRaisesRegex(ValueError, "separate"):
                    export_chart(str(source), "csv", str(destination))
            self.assertEqual(original.read_bytes(), b"original audio")
            self.assertEqual(stem.read_bytes(), b"original bass")
            self.assertEqual(alias.read_bytes(), b"original bass")

    def test_export_rechecks_late_alias_before_atomic_replace(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "chart.json"
            original = root / "recording.wav"
            destination = root / "output.txt"
            original.write_bytes(b"original audio")
            source.write_text(json.dumps({**CHART,"source_path":str(original)}), encoding="utf8")
            def render(chart, format_key, staged, contour):
                staged.write_text("export", encoding="utf8")
                destination.hardlink_to(original)
            with patch("chordpilot_export._write_chart", side_effect=render):
                with self.assertRaisesRegex(ValueError, "separate"):
                    export_chart(str(source), "txt", str(destination))
            self.assertEqual(destination.read_bytes(), b"original audio")
            self.assertEqual(original.read_bytes(), b"original audio")

    def test_partial_csv_failure_preserves_previous_export_and_cleans_staging(self):
        from unittest.mock import patch
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "chart.json"
            source.write_text(json.dumps(CHART), encoding="utf8")
            destination = root / "previous.csv"
            destination.write_bytes(b"previous export")

            def interrupted_write(chart, output):
                output.write_bytes(b"partial")
                raise OSError("disk full")

            with patch("chordpilot_export.write_csv", interrupted_write), self.assertRaisesRegex(OSError, "disk full"):
                export_chart(str(source), "csv", str(destination))
            self.assertEqual(destination.read_bytes(), b"previous export")
            self.assertEqual(set(root.iterdir()), {source, destination})

    def test_export_chart_supports_all_formats_and_rejects_unknown(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "chart.json"
            source.write_text(json.dumps(CHART), encoding="utf8")
            for format_name in ("txt", "csv", "json", "musicxml"):
                destination = root / f"out.{format_name}"
                result = export_chart(str(source), format_name.upper(), str(destination))
                self.assertTrue(result["ok"])
                self.assertEqual(result["format"], format_name)
                self.assertTrue(destination.exists())
                self.assertGreater(destination.stat().st_size, 0)
            with self.assertRaisesRegex(ValueError, "Unsupported export format"):
                export_chart(str(source), "pdf", str(root / "out.pdf"))


class Post76ExportKeyTests(unittest.TestCase):
    def test_written_key_normalizes_unicode_whitespace_and_full_mode_names(self):
        for label, fifths, mode in [
            (' G♭ major ', -6, 'major'), ('f♯ minor', 3, 'minor'),
            (' E♭m ', -6, 'minor'), ('D♭', -5, 'major'), ('C# major', 7, 'major'),
            ('D# minor', 6, 'minor'), ('D# major', -3, 'major'),
        ]:
            chart = {'key': label, 'tempo': 120, 'duration': 2, 'bars': [{'start':0,'chord':'F#6/9/C#'}]}
            root = ET.fromstring(render_musicxml(chart))
            self.assertEqual(root.findtext('.//key/fifths'),str(fifths),label)
            self.assertEqual(root.findtext('.//key/mode'),mode,label)
            if fifths == -6 and mode == 'major':
                self.assertEqual(root.findtext('.//root/root-step'),'G')
                self.assertEqual(root.findtext('.//bass/bass-step'),'D')
            self.assertEqual(chart['key'],label)

    def test_invalid_nominal_tempo_uses_same_safe_fallback_as_midi(self):
        for tempo in [1,1001,'60',True,float('nan')]:
            chart={'tempo':tempo,'time_signature':'4/4','duration':2,'bars':[{'start':0,'chord':'C',
                'chord_events':[{'start':0,'end':.5,'chord':'C'},{'start':.5,'end':2,'chord':'G'}]}]}
            root=ET.fromstring(render_musicxml(chart))
            self.assertEqual(root.findall('.//harmony')[1].findtext('offset'),'96',tempo)
            self.assertIsNone(root.find('.//metronome'))

    def test_unsupported_meter_uses_valid_fallback_and_does_not_create_zero_duration(self):
        for invalid in ['4/0','4/3','2/1000','300/4']:
            chart={'tempo':120,'time_signature':'4/4','bars':[{'start':0,'time_signature':invalid,'chord':'C'}]}
            root=ET.fromstring(render_musicxml(chart))
            self.assertEqual(root.findtext('.//time/beats'),'4',invalid)
            self.assertEqual(root.findtext('.//time/beat-type'),'4',invalid)
            self.assertEqual(root.findtext('.//note/duration'),'384',invalid)

    def test_nominal_quarter_bpm_maps_mixed_meter_and_pickup_without_beat_grid(self):
        chart={'tempo':120,'time_signature':'4/4','duration':2.5,'bars':[
            {'start':0,'number':1,'pickup_beats':2,'chord':'C','chord_events':[{'start':0,'end':.5,'chord':'C'},{'start':.5,'end':1,'chord':'G'}]},
            {'start':1,'number':2,'time_signature':'6/8','chord':'Am','chord_events':[{'start':1,'end':1.5,'chord':'Am'},{'start':1.5,'end':2.5,'chord':'D7'}]}]}
        measures=ET.fromstring(render_musicxml(chart)).findall('./part/measure')
        self.assertEqual(measures[1].findall('harmony')[1].findtext('offset'),'96')
        self.assertIn('2: D7',render_txt(chart)) # two written eighth beats
        self.assertEqual(bar_chord_events({'tempo':120,'time_signature':'6/8','bars':[{'start':0,'chord':'C'}]},0)[0]['end'],1.5)
        self.assertEqual(bar_chord_events({'tempo':120,'time_signature':'4/4','bars':[{'start':0,'pickup_beats':2,'chord':'C'}]},0)[0]['end'],1)

    def test_actual_millisecond_final_endpoint_matches_renderer_without_losing_chords(self):
        chart={"tempo":120,"time_signature":"4/4","duration":2.0004,"bars":[
            {"start":0,"chord":"C","chord_events":[{"start":0,"end":1,"chord":"C"},{"start":1,"end":2.0,"chord":"G"}]}]}
        saved=json.dumps(chart)
        self.assertEqual([x["chord"] for x in bar_chord_events(chart,0)],["C","G"])
        root=ET.fromstring(render_musicxml(chart))
        self.assertEqual(len(root.findall(".//harmony")),2)
        self.assertIn("2: G",render_txt(chart))
        with tempfile.TemporaryDirectory() as directory:
            path=Path(directory)/"out.csv";write_csv(chart,path)
            with path.open() as f:self.assertEqual([r["chord"] for r in csv.DictReader(f)],["C","G"])
        self.assertEqual(json.dumps(chart),saved)

    def test_compound_two_pulse_bar_maps_second_pulse_to_three_written_eighths(self):
        chart={"tempo":120,"time_signature":"6/8","duration":1.5,"beat_times":[0,.75,1.5],"bars":[
            {"start":0,"chord":"C","chord_events":[{"start":0,"end":.75,"chord":"C"},{"start":.75,"end":1.5,"chord":"G"}]}]}
        root=ET.fromstring(render_musicxml(chart))
        self.assertEqual(root.findall(".//harmony")[1].findtext("offset"),"144")
        self.assertIn("3: G",render_txt(chart))

    def test_three_eighth_pickup_matches_written_grid_not_one_coarse_pulse(self):
        chart = {"tempo": 120, "time_signature": "6/8", "duration": 2.25,
                 "beat_times": [0, .75, 1.5, 2.25], "bars": [
            {"start": 0, "pickup_beats": 3, "chord": "C",
             "chord_events": [{"start": 0, "end": .5, "chord": "C"},
                              {"start": .5, "end": .75, "chord": "N.C."}]},
            {"start": .75, "chord": "N.C."}]}
        pick = ET.fromstring(render_musicxml(chart)).find("./part/measure")
        self.assertEqual(pick.findtext("note/duration"), "144")
        self.assertEqual(pick.findall("harmony")[1].findtext("offset"), "96")
        self.assertIn("2: N.C.", render_txt(chart))

    def test_uppercase_M_keys_and_chords_stay_major_never_minor(self):
        from chordpilot_export import _export_key
        from chordpilot_export_symbols import export_candidate
        for raw, expected in [("CM", "C"), ("C M", "C"), ("EbM", "Eb"), ("GM", "G"), ("Cm", "Cm"), ("C minor", "Cm")]:
            with self.subTest(key=raw):
                self.assertEqual(_export_key(raw), expected)
        for sym, quality in [("CM", ""), ("C M", ""), ("CM6", "6"), ("CM6/9", "6/9"), ("CMadd9", "add9"), ("CM7", "maj7"), ("CM7#11", "maj7#11")]:
            with self.subTest(chord=sym):
                self.assertEqual(export_candidate(sym)["quality"], quality)
        for unsupported in ["CM11", "CM7b5", "CM7(b5)", "CM(maj7)"]:
            with self.subTest(unsupported=unsupported):
                self.assertIsNone(export_candidate(unsupported))

    def test_export_ignores_unresolvable_stale_foreign_source_paths(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "chart.json"
            dest = root / "out.txt"
            source.write_text(json.dumps({**CHART, "source_path": "stale?bad*path|song.wav"}), encoding="utf8")
            export_chart(str(source), "txt", str(dest))
            self.assertIn(CHART["title"], dest.read_text(encoding="utf8"))

    def test_musicxml_strips_xml10_illegal_control_characters(self):
        dirty = {
            **CHART,
            "title": "Song\x00Title\x0c",
            "bars": [
                {"number": 1, "start": 0.0, "chord": "C", "section": "Verse\x07", "lyrics": "Hello\x0bworld\x1f"}
            ]
        }
        xml_text = render_musicxml(dirty)
        root = ET.fromstring(xml_text)
        self.assertEqual(root.findtext("movement-title"), "SongTitle")
        self.assertEqual(root.findtext(".//rehearsal"), "Verse")
        self.assertEqual(root.findtext(".//words"), "Helloworld")


    def test_musicxml_gb_respelling_keeps_xml10_control_characters_stripped(self):
        dirty = {**CHART, "key": "Gb", "bars": [
            {"number": 1, "start": 0.0, "chord": "F#m\x0c7"},
            {"number": 2, "start": 2.0, "chord": "C#custom\x00"},
        ]}
        root = ET.fromstring(render_musicxml(dirty))
        self.assertEqual(root.find(".//harmony/kind").get("text"), "Gbm7")
        self.assertEqual(root.findtext(".//direction/direction-type/words"), "Dbcustom")


    def test_musicxml_imported_unpaired_surrogates_preserve_valid_unicode(self):
        chart = json.loads(r'{"title":"\ud800曲\ud834\udd1e","bars":[{"number":"\udfff","start":0,"chord":"F#m7","lyrics":"保\udc00留"}]}')
        root = ET.fromstring(render_musicxml({**CHART, **chart, "key": "Gb"}).encode("utf8"))
        self.assertEqual(root.findtext("movement-title"), "曲𝄞")
        self.assertEqual(root.find(".//measure").get("number"), "1")
        self.assertEqual(root.findtext(".//words"), "保留")

    def test_musicxml_imported_measure_id_strips_xml10_control_characters(self):
        chart = {**CHART, "bars": [
            {"number": "A\x001", "start": 0.0, "chord": "C"},
        ]}
        root = ET.fromstring(render_musicxml(chart))
        self.assertEqual(root.find(".//measure").get("number"), "A1")


    def test_notation_falls_back_to_nominal_tempo_for_unavailable_beat_grid(self):
        chart = {"tempo": 120, "time_signature": "4/4", "duration": 2,
                 "bars": [{"number": 1, "start": 0, "chord": "C",
                           "chord_events": [{"start": 0, "end": .75, "chord": "C"},
                                            {"start": .75, "end": 2, "chord": "G7"}]}]}
        expected = render_musicxml(chart)
        expected_text = render_txt(chart)
        self.assertEqual(ET.fromstring(expected).findall(".//harmony")[1].findtext("offset"), "144")
        for invalid in (None, 3, "bad", [False, True]):
            with self.subTest(grid=invalid):
                bad = {**chart, "beat_times": invalid}
                self.assertEqual(render_musicxml(bad), expected)
                self.assertEqual(render_txt(bad), expected_text)

    def test_plain_text_and_csv_export_preserve_valid_unicode_with_escaped_invalid_surrogates(self):
        chart = json.loads(r'{"title":"\ud800曲\ud834\udd1e","bars":[{"number":1,"start":0,"chord":"F#m7","lyrics":"保\udc00留","notes":"測試"}]}')
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "chart.json"
            source.write_text(json.dumps(chart), encoding="utf8")
            before = source.read_bytes()
            txt = Path(directory) / "chart.txt"
            csv_path = Path(directory) / "chart.csv"
            export_chart(str(source), "txt", str(txt))
            export_chart(str(source), "csv", str(csv_path))
            self.assertIn("曲𝄞", txt.read_text(encoding="utf8"))
            self.assertIn(r"保\udc00留", txt.read_text(encoding="utf8"))
            with csv_path.open(encoding="utf8", newline="") as handle:
                row = next(csv.DictReader(handle))
            self.assertEqual(row["lyrics"], r"保\udc00留")
            self.assertEqual(row["notes"], "測試")
            self.assertEqual(source.read_bytes(), before)

    def test_irealpro_export_encodes_chords_sections_repeats_and_html_safely(self):
        from urllib.parse import unquote
        from chordpilot_export import export_chart, render_irealpro_html, render_irealpro_url

        chart = {
            "title": "A=B <Test>",
            "composer": "Leah = Dou",
            "key": "F",
            "tempo": 130,
            "time_signature": "4/4",
            "duration": 8,
            "bars": [
                {"number": 1, "start": 0, "section": "Intro", "chord": "N.C."},
                {"number": 2, "start": 2, "section": "Verse", "chord": "Gm7", "repeat_start": True},
                {
                    "number": 3, "start": 4, "section": "Verse", "chord": "Bm7b5/F",
                    "chord_events": [
                        {"start": 4.0, "end": 5.0, "chord": "Bm7b5/F"},
                        {"start": 5.0, "end": 6.0, "chord": "C7sus4"},
                    ],
                },
                {"number": 4, "start": 6, "section": "Chorus", "chord": "Cmaj7/G", "repeat_end": 2},
            ],
        }
        url = render_irealpro_url(chart)
        self.assertTrue(url.startswith("irealbook://"))
        decoded = unquote(url[len("irealbook://"):])
        fields = decoded.split("=")
        self.assertEqual(len(fields), 6)
        self.assertEqual(fields[0], "A B <Test>")
        self.assertEqual(fields[1], "Leah Dou")
        self.assertEqual(fields[3], "F")
        self.assertEqual(fields[4], "n")
        body = fields[5]
        self.assertIn("*iT44[n ]*V{G-7 |Bh7/F C7sus ]*A[C^7/G }", body)

        html_text = render_irealpro_html(chart)
        self.assertIn("<title>A=B &lt;Test&gt; — iReal Pro</title>", html_text)
        self.assertIn('href="irealbook://', html_text)

        with tempfile.TemporaryDirectory() as directory:
            src = Path(directory) / "chart.json"
            dst = Path(directory) / "song-irealpro.html"
            src.write_text(json.dumps(chart), encoding="utf8")
            result = export_chart(str(src), "irealpro", str(dst))
            self.assertEqual(result["format"], "irealpro")
            self.assertEqual(dst.read_text(encoding="utf8"), html_text)


if __name__ == "__main__":
    unittest.main()


class OptionalExportInputProtectionTests(unittest.TestCase):
    def test_lyrics_and_explicit_review_input_paths_cannot_be_export_destinations(self):
        import tempfile,json
        from pathlib import Path
        from chordpilot_export import export_chart
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            chart=root/"chart.json";voice=root/"vocals.wav"
            contour=root/"contour.json";edited=root/"edited.json";drums=root/"drums.json"
            for p in (voice,contour,edited,drums):p.write_bytes(b"opaque original")
            chart.write_text(json.dumps({"bars":[],"lyrics":{"ok":True,"source_path":str(voice)}}))
            with self.assertRaisesRegex(ValueError,"separate output"):
                export_chart(str(chart),"json",str(voice))
            for opt,target in (("reviewed_melody_contour",contour),("edited_midi_projection",edited),("reviewed_drum_velocities",drums)):
                with self.subTest(opt=opt), self.assertRaisesRegex(ValueError,"separate output"):
                    export_chart(str(chart),"midi",str(target),**{opt:str(target)})
            self.assertTrue(all(p.read_bytes()==b"opaque original" for p in (voice,contour,edited,drums)))
