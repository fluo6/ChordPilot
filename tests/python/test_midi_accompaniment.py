import unittest
from test_midi_export import parse_midi
from chordpilot_midi import render_midi


def note_events(track):
    return [(t, status, pitch) for t, status, pitch, *_ in track if status in (146, 130)]


class AccompanimentTests(unittest.TestCase):
    def test_changes_inversions_and_unknown_symbols_silence(self):
        chart = {"midi_track":"accompaniment","tempo":120,"accompaniment_events":[
            {"start":0, "end":1,"chord":"C/E"},
            {"start":1, "end":2,"chord":"N.C."},
            {"start":2, "end":3,"chord":"F7unsupported"},
            {"start":3, "end":4,"chord":"D♭m7"},
            {"start":4, "end":5,"chord":"Dbm7"},
            {"start":5, "end":6,"chord":"G6/9/F#"},
        ]}
        _, (_, keys) = parse_midi(render_midi(chart))
        self.assertEqual(keys[0],(0,255,3,b"Generated accompaniment (chart chords)"))
        notes=note_events(keys)
        self.assertEqual([p for t,s,p in notes if (t,s)==(0,146)],[52,60,67])
        self.assertFalse(any(1920<t<5760 for t,_,_ in notes))
        self.assertFalse(any(t==7680 for t,_,_ in notes))  # same chord continues without barline reattack
        self.assertEqual(min(p for t,s,p in notes if (t,s)==(9600,146)),54)  # explicit slash bass, not 6/9
        self.assertEqual([s for t,s,p in notes if (t,p)==(9600,71)],[130,146])

    def test_opt_in_track_appended_and_existing_tracks_unchanged(self):
        data={"tempo":120,"beat_times":[.1,.6,1.2,1.7],
              "bars":[{"start":.1,"bass_events":[{"start":.4,"end":1.1,"midi":29}]}],
              "drums":{"ok":True,"events":[{"time":.6,"instrument":"kick"}]},
              "melody":{"ok":True,"events":[{"start":.6,"end":1.2,"midi":65}]}}
        chord=[{"start":.6,"end":1.2,"chord":"C"}]
        _, old=parse_midi(render_midi(data))
        _, combined=parse_midi(render_midi({**data,"accompaniment_events":chord}))
        _, single=parse_midi(render_midi({**data,"midi_track":"accompaniment","accompaniment_events":chord}))
        self.assertEqual(combined[:-1],old)
        # REAPER collapses the standalone file into one track and uses its
        # first track name. Only the opted-in name may differ from the conductor.
        self.assertEqual(single[0][0], (0, 255, 3, b"Generated accompaniment (chart chords)"))
        self.assertEqual(single[0][1:], old[0][1:])
        self.assertEqual(single[1], combined[-1])
        self.assertIn((1152,146,48),note_events(single[-1]))
        self.assertIn((2112,130,48),note_events(single[-1]))
        self.assertEqual(render_midi({**data,"midi_track":"bass"}),render_midi({**data,"midi_track":"bass","accompaniment_events":chord}))

    def test_nothing_to_generate_is_explicit(self):
        with self.assertRaisesRegex(ValueError,"No supported chart chords"):
            render_midi({"midi_track":"accompaniment","accompaniment_events":[{"start":0,"end":1,"chord":"C7oops"}]})

    def test_explicit_gap_and_overlap_are_not_turned_into_generated_harmony(self):
        one = {"start":0,"end":1,"chord":"C"}
        two = {"start":2,"end":3,"chord":"C"}
        make = lambda events: {"midi_track":"accompaniment","tempo":120,"accompaniment_events":events}
        _, (_, keys) = parse_midi(render_midi(make([one,two])))
        self.assertEqual([(t,s) for t,s,p in note_events(keys) if p==48],
                         [(0,146),(1920,130),(3840,146),(5760,130)])
        with self.assertRaisesRegex(ValueError,"non-overlapping"):
            render_midi(make([one,{**two,"start":.5}]))

    def test_exact_chart_aliases_generate_same_notes_without_guessing_unknown_suffixes(self):
        def midi(symbol):
            return render_midi({"midi_track": "accompaniment", "tempo":120,
                                "accompaniment_events":[{"start":0,"end":1,"chord":symbol}]})
        aliases = {"C-":"Cm", "C-7":"Cm7", "Cmin9":"Cm9", "Co":"Cdim",
                   "C°7":"Cdim7", "Cø":"Cm7b5", "C7(sus4)":"C7sus4",
                   "Cma7":"Cmaj7", "C7+5":"C7#5", "Abminor7/Eb":"Abm7/Eb",
                   "Cm(maj7)":"Cmmaj7", "C−7":"Cm7", "Cø7":"Cm7b5",
                   "C-7b5":"Cm7b5", "C-7(b5)":"Cm7b5", "C−7♭5":"Cm7b5",
                   "Cmin7b5":"Cm7b5", "CM7#11":"Cmaj7#11", "C-6/9":"Cm6/9",
                   "C-add9":"Cmadd9", "C-maj7":"Cmmaj7", "C-M7":"Cmmaj7",
                   "Cmi7":"Cm7", "C7(+5)":"C7#5", "C–7":"Cm7"}
        for alias, canonical in aliases.items():
            with self.subTest(alias=alias):
                self.assertEqual(midi(alias), midi(canonical))
        for unknown in ["C7oops", "Cmaj7garbage", "C-7garbage", "C6/9/F#garbage", "C-(foo)"]:
            with self.subTest(unknown=unknown):
                with self.assertRaisesRegex(ValueError, "No supported chart chords"):
                    midi(unknown)

class Post76ExactSymbolParity(unittest.TestCase):
    def test_exact_aliases_and_case_are_identical_in_both_exporters(self):
        from chordpilot_export import chord_to_harmony
        for alias, canonical in [('C MIN7 ', 'Cm7'), ('CMAJ7', 'Cmaj7'), ('C DIM7', 'Cdim7'), ('C7(SUS4)', 'C7sus4'),
                                 ('D♭MIN9/ A♭', 'Dbm9/Ab'), ('Cmi7b5','Cm7b5'), ('C-M7','Cmmaj7')]:
            def midi(symbol):
                return render_midi({'midi_track':'accompaniment','tempo':120,'accompaniment_events':[{'start':0,'end':1,'chord':symbol}]})
            with self.subTest(alias=alias):
                self.assertEqual(midi(alias),midi(canonical))
                a,b=chord_to_harmony(alias),chord_to_harmony(canonical)
                self.assertEqual(a.findtext('kind'),b.findtext('kind'))
                self.assertEqual(a.findtext('root/root-step'),b.findtext('root/root-step'))
                self.assertEqual(a.findtext('bass/bass-step'),b.findtext('bass/bass-step'))

    def test_unknown_chord_is_unresolved_xml_not_guessed_and_midi_silent(self):
        from chordpilot_export import chord_to_harmony
        for symbol in ['C7oops','Cmaj7garbage','C-7garbage','C7#15','C-(foo)','H7','?']:
            with self.subTest(symbol=symbol):
                xml=chord_to_harmony(symbol)
                self.assertEqual(xml.tag,'direction')
                self.assertEqual(xml.findtext('direction-type/words'),symbol)
                self.assertIsNone(xml.find('root'))
                with self.assertRaisesRegex(ValueError,'No supported chart chords'):
                    render_midi({'midi_track':'accompaniment','accompaniment_events':[{'start':0,'end':1,'chord':symbol}]})
