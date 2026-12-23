import json
import struct
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
from chordpilot_export import export_chart


def parse_midi(data):
    header, header_length, kind, count, resolution = struct.unpack(">4sIHHH", data[:14])
    assert header == b"MThd" and header_length == 6 and kind == 1
    cursor = 14
    tracks = []
    def varlen():
        nonlocal cursor
        value = 0
        while True:
            byte = data[cursor]
            cursor += 1
            value = value * 128 + (byte & 127)
            if byte < 128:
                return value
    for _ in range(count):
        tag, size = struct.unpack(">4sI", data[cursor:cursor + 8])
        assert tag == b"MTrk"
        cursor += 8
        end, time = cursor + size, 0
        events = []
        while cursor < end:
            time += varlen()
            status = data[cursor]
            cursor += 1
            if status == 255:
                mode = data[cursor]
                cursor += 1
                length = varlen()
                events.append((time, status, mode, data[cursor:cursor + length]))
            else:
                length = 1 if status & 240 == 192 else 2
                events.append((time, status, *data[cursor:cursor + length]))
            cursor += length
        assert cursor == end and events[-1][1:] == (255, 47, b"")
        tracks.append(events)
    assert cursor == len(data)
    return resolution, tracks


class MidiExportTests(unittest.TestCase):
    def export(self, chart):
        with tempfile.TemporaryDirectory() as tmp:
            source, target = Path(tmp, "chart.json"), Path(tmp, "chart.mid")
            source.write_text(json.dumps(chart), encoding="utf-8")
            result = export_chart(str(source), "midi", str(target))
            self.assertEqual(result["format"], "midi")
            self.assertEqual(json.loads(source.read_text()), chart)
            return parse_midi(target.read_bytes())

    def test_export_uses_three_performance_tracks_with_expected_clock_and_channels(self):
        resolution, (clock, bass, drums, melody) = self.export({
            "tempo": 120, "time_signature": "3/4", "duration": 4,
            "bars": [{"bass_events": [{"start": .25, "end": 1, "midi": 40, "attack_start": .25}]},
                     {"bass_events": [{"start": 1, "end": 1.5, "midi": 40, "attack_start": .25},
                                      {"start": 1.5, "end": 1.8, "midi": 40, "attack_start": 1.5}]}],
            "drums": {"ok": True, "events": [{"time": .5, "instrument": "kick", "score": .42},
                                              {"time": .5, "instrument": "hihat", "score": .99}]},
            "melody": {"ok": True, "events": [{"start": .3, "end": .8, "midi": 66, "pitch_midi": 66.17}]},
        })
        self.assertEqual(resolution, 960)
        self.assertIn((0, 255, 81, (500000).to_bytes(3,'big')), clock)
        self.assertIn((0, 255, 88, bytes([3, 2, 24, 8])), clock)
        self.assertEqual([track[0] for track in (bass, drums, melody)],
                         [(0,255,3,b"Bass"),(0,255,3,b"Drums"),(0,255,3,b"Lead melody")])
        self.assertEqual([(q, status, pitch) for q,status,pitch,*_ in bass if status in (128,144)],
                         [(480,144,40),(2880,128,40),(2880,144,40),(3456,128,40)])
        self.assertEqual([(q,pitch) for q,status,pitch,*_ in drums if status == 153],[(960,36),(960,42)])
        self.assertEqual([(q,pitch) for q,status,pitch,*_ in melody if status == 145],[(576,66)])

    def test_retriggers_are_separate_but_do_not_leave_overlapping_same_pitch_notes(self):
        _, (_, drums) = self.export({"tempo": 120, "bars":[{}], "drums":{"ok":True, "events":[
            {"time":.1,"instrument":"kick"},{"time":.12,"instrument":"kick"},
            {"time":.12,"instrument":"kick"},{"time":.3,"instrument":"unknown"}]}})
        self.assertEqual([(q,c) for q,c,*_ in drums if c in (137,153)],
                         [(192,153),(230,137),(230,153),(326,137)])

    def test_no_valid_detected_notes_returns_an_explicit_error(self):
        with self.assertRaisesRegex(ValueError, "No detected"):
            self.export({"tempo": 120, "bars":[{"bass_events":[{"start":0,"end":1,"midi":200}]}]})

    def test_single_track_keeps_performance_clock_and_declared_meter_changes(self):
        resolution, (clock, bass) = self.export({
            "tempo": 120, "time_signature": "4/4", "midi_track": "bass",
            "beat_times": [.2, .7, 1.4, 1.8],
            "bars": [{"start":.2,"bass_events":[{"start":.7,"end":1.6,"midi":40}]},
                     {"start":1.4,"time_signature":"3/4"}],
            "drums": {"ok": True,"events":[{"time": .7,"instrument":"snare"}]},
        })
        self.assertEqual(resolution, 960)
        self.assertEqual(bass[0],(0,255,3,b"Bass"))
        self.assertEqual([(t,int.from_bytes(x,'big')) for t,_,kind,x in clock if kind==81],
                         [(0,500000),(1344,700000),(2304,400000)])
        self.assertIn((2304,255,88,bytes([3,2,24,8])),clock)
        self.assertEqual([(t,status) for t,status,*_ in bass if status in (128,144)],[(1344,144),(2784,128)])

    def test_bar_local_meter_returns_to_chart_default_when_override_ends(self):
        _, (clock, bass) = self.export({"tempo":120,"time_signature":"4/4","midi_track":"bass","bars":[
            {"start":0,"bass_events":[{"start":0,"end":1,"midi":40}]},
            {"start":2,"time_signature":"3/4"},{"start":3.5}]})
        self.assertEqual([(t,x[:2]) for t,_,kind,x in clock if kind==88],
                         [(0,bytes([4,2])),(3840,bytes([3,2])),(6720,bytes([4,2]))])

    def test_meter_with_ambiguous_detected_pulse_uses_constant_clock_without_moving_notes(self):
        _, (clock, drums) = self.export({
            "tempo": 100, "time_signature": "6/8", "midi_track":"drums",
            "beat_times": [.1,.6,1.3], "bars": [],
            "drums": {"ok": True,"events":[{"time": .6,"instrument":"snare"}]},
        })
        self.assertEqual([(t,int.from_bytes(x,'big')) for t,_,kind,x in clock if kind==81],[(0,600000)])
        self.assertIn((960,153,38,80),drums)
        self.assertIn((0,255,88,bytes([6,3,24,8])),clock)

    def test_empty_requested_track_does_not_export_a_different_track(self):
        with self.assertRaisesRegex(ValueError,"No detected bass"):
            self.export({"midi_track":"bass","drums":{"ok":True,"events":[{"time":0,"instrument":"kick"}]}})

    def test_reviewed_bass_only_disables_tick_allowance_for_the_edited_edge(self):
        def notes(first=None, second=None, attack=1):
            spans = [{"start":1,"end":1.9995,"midi":40,"attack_start":1,**(first or {})},
                     {"start":2,"end":3,"midi":40,"attack_start":attack,**(second or {})}]
            _, (_, bass) = self.export({"tempo":120,"midi_track":"bass",
                                        "bars":[{"bass_events":[span]} for span in spans]})
            return [(t, status) for t, status, *_ in bass if status in (128,144)]
        # Changing a distant release (or attack) must not affect the join.
        self.assertEqual(notes(second={"end":2.8,"reviewed_end":True}), [(1920,144),(5376,128)])
        self.assertEqual(notes(first={"start":1.1,"reviewed_start":True}), [(2112,144),(5760,128)])
        split = [(1920,144),(3839,128),(3840,144),(5760,128)]
        self.assertEqual(notes(first={"reviewed_end":True}), split)
        self.assertEqual(notes(second={"reviewed_start":True}), split)
        self.assertEqual(notes(first={"end":2,"reviewed_end":True}), [(1920,144),(5760,128)])
        self.assertEqual(notes(first={"end":2},attack=2),
                         [(1920,144),(3840,128),(3840,144),(5760,128)])
