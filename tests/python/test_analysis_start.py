import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
import chordpilot_analysis as analysis
from chordpilot_common import normalize_analysis_options, options_cache_suffix


class AnalysisStartTests(unittest.TestCase):
    def test_opt_in_does_not_change_zero_start_or_its_cache_key(self):
        base = normalize_analysis_options({})
        self.assertEqual(normalize_analysis_options({"analysis_start": 0}), base)
        self.assertEqual(normalize_analysis_options({"analysis_start": 11})["analysis_start"], 11)
        self.assertNotEqual(options_cache_suffix(base), options_cache_suffix(normalize_analysis_options({"analysis_start": 11})))

    def test_rhythm_crop_restores_source_times_for_meter_and_pickup(self):
        audio = list(range(100))
        result = {
            "beat_times": [.25, .75, 1.25], "downbeat_times": [.75],
            "measure_grid": [{"start": .25, "end": .75, "beats": 1, "pickup_beats": 1},
                             {"start": .75, "end": 1.75, "beats": 2}],
            "tempo": 120,
        }
        with patch.object(analysis, "_estimate_rhythm", return_value=result) as engine:
            actual = analysis.estimate_rhythm(audio, 10, None, {"analysis_start": 2.5})
        self.assertEqual(engine.call_args.args[0], audio[25:])
        self.assertEqual(actual["beat_times"], [2.75, 3.25, 3.75])
        self.assertEqual(actual["downbeat_times"], [3.25])
        self.assertEqual(actual["measure_grid"][0], {"start": 2.75, "end": 3.25, "beats": 1, "pickup_beats": 1})
        self.assertEqual(result["beat_times"], [.25,.75,1.25])
        self.assertEqual(len(audio),100)

    def test_invalid_end_is_rejected_before_rhythm_detection(self):
        with self.assertRaisesRegex(ValueError, "at least one second"):
            analysis.estimate_rhythm(list(range(100)), 10, None, {"analysis_start": 9.5})

    def test_no_beat_fallback_does_not_create_bars_in_excluded_intro(self):
        import numpy as np
        bars = analysis.estimate_bars_from_audio(
            np.zeros(8000), 1000, 120, "4/4", [], np, options={"analysis_start": 3.5},
        )
        self.assertEqual([bar["start"] for bar in bars], [3.5, 5.5, 7.5])

class ExactMillisecondCropTests(unittest.TestCase):
    def test_one_second_remaining_at_exact_decimal_sample_boundary(self):
        # 0.14 * 22050 has a spurious fractional sample in binary floating point.
        for sr, start_ms in ((22050, 140), (44100, 140), (48000, 136)):
            with self.subTest(sr=sr):
                start = start_ms / 1000
                first = sr * start_ms // 1000
                audio = bytes(first + sr)
                with patch.object(analysis, "_estimate_rhythm", return_value={"beat_times":[0]}) as engine:
                    actual = analysis.estimate_rhythm(audio, sr, None, {"analysis_start":start})
                    self.assertEqual(len(engine.call_args.args[0]), sr)
                    self.assertEqual(actual["beat_times"], [start])
                    with self.assertRaises(analysis.AnalysisStartError):
                        analysis.estimate_rhythm(audio[:-1], sr, None, {"analysis_start":start})

    def test_one_second_remaining_at_off_millisecond_exact_pcm_boundary(self):
        for sr, first in ((22050,1004),(44100,1004),(48000,1002)):
            with self.subTest(sr=sr):
                start = first / sr
                audio = bytes(first + sr)
                with patch.object(analysis, "_estimate_rhythm", return_value={"beat_times":[0]}) as engine:
                    actual = analysis.estimate_rhythm(audio,sr,None,{"analysis_start":start})
                    self.assertEqual(len(engine.call_args.args[0]),sr)
                    self.assertEqual(actual["beat_times"],[round(start,3)])
                    with self.assertRaises(analysis.AnalysisStartError):
                        analysis.estimate_rhythm(audio[:-1],sr,None,{"analysis_start":start})
