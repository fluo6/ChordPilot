import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from test_midi_export import parse_midi
from chordpilot_drum_velocity import match_reviewed_drums, matched_projection_velocities
from chordpilot_export import _known_export_inputs, _saved_piano_events, export_chart
from chordpilot_melody_bends import bend_messages, load_melody_contour
from chordpilot_midi import _clock, render_midi


class PostPr79MidiFixesTests(unittest.TestCase):
    def _base_chart(self):
        return {
            "tempo": 120,
            "time_signature": "4/4",
            "beat_times": [0.25, 0.75, 1.25, 1.75],
            "bars": [{
                "start": 0.0,
                "end": 2.0,
                "chord": "C",
                "chord_events": [{"start": 0.0, "end": 2.0, "chord": "C"}],
                "bass_events": [{"start": 0.0, "end": 1.0, "midi": 36}],
            }],
            "drums": {
                "ok": True,
                "fingerprint": "drum-fp",
                "events": [{"time": 0.5, "instrument": "kick"}],
            },
            "melody": {
                "ok": True,
                "source": "vocals",
                "fingerprint": "mel-fp",
                "events": [{"start": 0.2, "end": 0.8, "midi": 64}],
            },
        }

    def test_match_reviewed_drums_rejects_stale_or_failed_saved_drums(self):
        for bad in ({"ok": False, "events": [{"time": 0.5, "instrument": "kick"}]},
                    {"ok": True, "stale": True, "events": [{"time": 0.5, "instrument": "kick"}]}):
            chart = self._base_chart()
            chart["drums"] = bad
            raw = json.dumps({"chart": chart}).encode()
            evidence = {
                "schema": 1,
                "usage": "review-evidence-only",
                "session_sha256": hashlib.sha256(raw).hexdigest(),
                "hits": [{"index": 0, "time": 0.5, "instrument": "kick", "midi_velocity": 95}],
            }
            with self.assertRaisesRegex(ValueError, "current drum analysis"):
                match_reviewed_drums(raw, evidence)

    def test_matched_projection_velocities_validates_source_bars(self):
        chart = self._base_chart()
        chart["bars"] = None
        proj = self._base_chart()
        with self.assertRaisesRegex(ValueError, "bars are invalid"):
            matched_projection_velocities(chart, proj, {(0, 36): 90})

    def test_load_melody_contour_requires_nonempty_fingerprint(self):
        chart = self._base_chart()
        chart["melody"]["fingerprint"] = None
        raw = json.dumps({"chart": chart}).encode()
        with tempfile.TemporaryDirectory() as tmp:
            contour_path = Path(tmp, "contour.json")
            contour_path.write_text(json.dumps({
                "schema": 1,
                "usage": "review-evidence-only",
                "session_sha256": hashlib.sha256(raw).hexdigest(),
                "melody_fingerprint": None,
                "parameters": {"sample_rate": 22050, "hop_samples": 220},
                "notes": [],
            }), encoding="utf8")
            with self.assertRaisesRegex(ValueError, "does not match"):
                load_melody_contour(contour_path, raw, chart["melody"])

    def test_bend_messages_clamps_reset_before_next_voiced_segment(self):
        # 5ms hop: prior voiced frame at 0.210, unvoiced gap at 0.215, next voiced segment at 0.220.
        # Unclamped prior+0.015 (0.225) would land after the next voiced sample at 0.220.
        to_tick = lambda t: round(t * 960)
        contour = [{
            "index": 0,
            "start": 0.20,
            "end": 0.50,
            "midi": 64,
            "samples": [
                {"time": 0.205, "midi": 64.5, "confidence": 0.9, "voiced": True, "usable": True},
                {"time": 0.210, "midi": 64.6, "confidence": 0.9, "voiced": True, "usable": True},
                {"time": 0.215, "midi": None, "confidence": 0.1, "voiced": False, "usable": False},
                {"time": 0.220, "midi": 64.8, "confidence": 0.9, "voiced": True, "usable": True},
                {"time": 0.225, "midi": 64.9, "confidence": 0.9, "voiced": True, "usable": True},
            ],
        }]
        msgs = bend_messages(contour, {64: [(0.20, 0.50, 80)]}, 1, to_tick, [(192, 480, 64)])
        bends = [(tick, data[1] + 128 * data[2]) for tick, _, data in msgs if data[0] == 0xE1]
        # Verify the center reset between the two segments happens at or before 0.215s (tick 206),
        # never after the 0.220s (tick 211) bend.
        t_unvoiced = to_tick(0.215)
        t_next = to_tick(0.220)
        resets_between = [tick for tick, val in bends if val == 8192 and 192 < tick < 480]
        self.assertTrue(resets_between)
        self.assertLessEqual(resets_between[0], t_unvoiced)
        self.assertTrue(any(tick == t_next and val > 8192 for tick, val in bends))

    def test_tick_at_clamps_non_monotonic_tempo_boundary(self):
        b0 = 480.4999 / 1920
        b1 = b0 + 0.50000049
        b2 = b1 + 0.6
        chart = {
            "tempo": 120,
            "time_signature": "4/4",
            "beat_times": [b0, b1, b2],
            "bars": [{"start": 0.0, "end": 2.0, "bass_events": [
                {"start": b1 - 1e-6, "end": b1 + 1e-6, "midi": 40}
            ]}],
        }
        _, tick_at = _clock(chart, chart["bars"])
        self.assertLessEqual(tick_at(b1 - 1e-6), tick_at(b1))
        self.assertLessEqual(tick_at(b1), tick_at(b1 + 1e-6))
        _, (_, bass_track) = parse_midi(render_midi(chart))
        note_events = [(tick, status) for tick, status, *_ in bass_track if status in (0x80, 0x90)]
        self.assertEqual([s for _, s in note_events], [0x90, 0x80])
        self.assertLess(note_events[0][0], note_events[1][0])

    def test_render_midi_validates_drum_velocities_and_track_presence(self):
        chart = self._base_chart()
        for bad_vel in (0, 128, -5, True, 80.5):
            with self.assertRaisesRegex(ValueError, "integer from 1 to 127"):
                render_midi(chart, reviewed_drum_velocities={(0, 36): bad_vel})
        with self.assertRaisesRegex(ValueError, "detected drum hits"):
            render_midi({**chart, "midi_track": "melody"}, reviewed_drum_velocities={(0, 36): 90})
        no_drums = {**chart, "drums": {"ok": True, "events": []}}
        with self.assertRaisesRegex(ValueError, "detected drum hits"):
            render_midi(no_drums, reviewed_drum_velocities={(0, 36): 90})

    def test_edited_projection_beat_times_none_duplicate_source_malformed_and_stray_accompaniment(self):
        chart = self._base_chart()
        chart["beat_times"] = None
        chart["accompaniment_events"] = [{"start": 0.0, "end": 2.0, "chord": "C"}]
        chart["melody"]["events"] = [
            {"start": 0.2, "end": 0.8, "midi": 64},
            {"start": 0.2, "end": 0.8, "midi": 64},
            {"start": 1.0, "end": 1.5, "midi": 67},
        ]
        raw = json.dumps({"chart": chart, "audio": {"coverPath": "cover.jpg"}}).encode()
        self.assertIn(Path("cover.jpg"), _known_export_inputs(json.loads(raw)))
        self.assertEqual(_saved_piano_events({"bars": None}), [])
        self.assertEqual(_saved_piano_events({"bars": ["bad"]}), [])

        contour = {
            "schema": 1,
            "usage": "review-evidence-only",
            "melody_fingerprint": "mel-fp",
            "session_sha256": hashlib.sha256(raw).hexdigest(),
            "parameters": {"sample_rate": 22050, "hop_samples": 220},
            "notes": [
                {
                    "index": 0, "start": 0.2, "end": 0.8, "midi": 64,
                    "samples": [{"time": 0.30 + i * 0.01, "midi": 64.7, "confidence": 0.95, "voiced": True, "usable": True} for i in range(3)],
                },
                {
                    "index": 2, "start": 1.0, "end": 1.5, "midi": 67,
                    "samples": [{"time": 1.10 + i * 0.01, "midi": 67.6, "confidence": 0.95, "voiced": True, "usable": True} for i in range(3)],
                },
            ],
        }
        # Projection uses beat_times=[] (normalized desktop shape), removes one duplicate 64 note,
        # and injects stray accompaniment_events that must be stripped.
        proj = json.loads(json.dumps(chart))
        proj["beat_times"] = []
        proj["melody"]["events"] = [
            {"start": 0.2, "end": 0.8, "midi": 64},
            {"start": 1.0, "end": 1.5, "midi": 67},
        ]
        with tempfile.TemporaryDirectory() as tmp:
            s_path, c_path, p_path, out_path = (Path(tmp, k) for k in ("s.json", "c.json", "p.json", "out.mid"))
            s_path.write_bytes(raw)
            c_path.write_text(json.dumps(contour), encoding="utf8")
            p_path.write_text(json.dumps(proj), encoding="utf8")
            res = export_chart(str(s_path), "midi", str(out_path),
                               reviewed_melody_contour=str(c_path),
                               edited_midi_projection=str(p_path))
            # Duplicate source note (index 0) must NOT match; unique note (index 2) MUST match.
            self.assertEqual(res["matched_contours"], 1)
            self.assertEqual(res["unmatched_contours"], 1)
            _, tracks = parse_midi(out_path.read_bytes())
            # Stray accompaniment_events must be stripped (only Tempo + Bass + Drums + Melody = 4 tracks).
            self.assertEqual(len(tracks), 4)

            # Malformed bars and unhashable event key fail closed with ValueError.
            bad_bars = {**proj, "bars": None}
            p_path.write_text(json.dumps(bad_bars), encoding="utf8")
            with self.assertRaisesRegex(ValueError, "clock differs"):
                export_chart(str(s_path), "midi", str(Path(tmp, "out2.mid")),
                             reviewed_melody_contour=str(c_path),
                             edited_midi_projection=str(p_path))

            bad_event = json.loads(json.dumps(proj))
            bad_event["melody"]["events"] = [{"start": [0.2], "end": 0.8, "midi": 64}]
            p_path.write_text(json.dumps(bad_event), encoding="utf8")
            with self.assertRaisesRegex(ValueError, "Malformed edited melody events"):
                export_chart(str(s_path), "midi", str(Path(tmp, "out3.mid")),
                             reviewed_melody_contour=str(c_path),
                             edited_midi_projection=str(p_path))


if __name__ == "__main__":
    unittest.main()
