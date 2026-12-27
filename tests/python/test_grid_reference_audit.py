import copy
import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("grid", Path(__file__).parents[2] / "scripts/testing/grid-reference-audit.py")
grid = importlib.util.module_from_spec(spec)
spec.loader.exec_module(grid)


def control():
    return dict(source_sha256="a"*64, duration_s=15, basis="synthetic",
                windows={"beat": [[0, 4], [5, 12]], "downbeat": [[0, 4], [5, 10]]},
                points={"beat": [0, 1, 2, 5, 6, 7, 8, 9, 10],
                        "downbeat": [0, 5, 7, 9]},
                uncertain={"beat": [[12, 13]], "downbeat": [[12, 13]]},
                no_pulse=[[3, 4], [10.5, 12]],
                meter_changes=[{"time": 5, "meter": "2/4"}])


def predicted():
    return dict(source_sha256="a"*64, duration_s=15,
                origin="automatic", beats=[0, 1, 2, 3.5, 5, 6, 7, 8, 9, 10, 11, 12.5, 14],
                downbeats=[0, 5, 9, 12.5, 14])


class GridAudit(unittest.TestCase):
    def test_matching_is_one_to_one_and_prioritizes_cardinality(self):
        self.assertEqual(grid.match([1, 1.08], [.95, 1.02], .07), 2)
        self.assertEqual(grid.match([1], [.98, 1.02], .07), 1)

    def test_hold_fade_and_meter_are_separate(self):
        row = grid.audit(control(), predicted(), [.07])
        self.assertEqual(row["beat"]["point_scores"]["70ms"]["matched"], 9)
        self.assertEqual(row["beat"]["predictions_outside_scored_windows"], 2)
        self.assertEqual(row["beat"]["no_pulse_false_outputs"], [1, 1])
        self.assertEqual(row["beat"]["uncertain_intervals_covered"], [True])
        self.assertEqual(row["downbeat"]["point_scores"]["70ms"]["matched"], 3)
        self.assertIn("not validated", row["meter_caveat"])

    def test_cross_window_match_disallowed_even_within_tolerance(self):
        ref = control()
        ref["windows"]["beat"] = [[0, 4], [4, 15]]
        ref["points"]["beat"] = [4]
        ref["uncertain"]["beat"] = []
        found = predicted()
        found["beats"] = [3.999]
        self.assertEqual(grid.audit(ref, found, [.05])["beat"]["point_scores"]["50ms"]["matched"], 0)

    def test_source_duration_origin_and_provenance_gate(self):
        for target, key, value in [
            ("ref", "basis", "acoustic_proxy"),
            ("pred", "source_sha256", "b"*64),
            ("pred", "duration_s", 14),
            ("pred", "origin", "corrected"),
        ]:
            ref, found = control(), predicted()
            (ref if target == "ref" else found)[key] = value
            with self.subTest(key=key), self.assertRaises(ValueError):
                grid.audit(ref, found, [.07])

    def test_uncertain_coverage_never_fills_point_score(self):
        row = grid.audit(control(), predicted(), [.07])
        self.assertEqual(row["beat"]["point_scores"]["70ms"]["predicted"], 11)
        self.assertNotIn("point_scores", grid.audit(
            {**control(), "windows": {}, "points": {}, "no_pulse":[]}, predicted(), [.07]
        )["beat"])

    def test_reject_unsorted_points_and_uncertainty_in_scored_regions(self):
        for change in ({"points": {"beat": [1, 0]}}, {"uncertain": {"beat":[[1, 2]]}}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                grid.audit({**control(), **change}, predicted(), [.07])

    def test_no_labels_is_not_perfect(self):
        ref = copy.deepcopy(control())
        ref["points"]["downbeat"].clear()
        found = predicted()
        found["downbeats"] = []
        self.assertIsNone(grid.audit(ref, found, [.07])["downbeat"]["point_scores"]["70ms"]["f1"])

    def test_explicit_unsupported_downbeats_are_not_scored_as_failed(self):
        ref, found = control(), {**predicted(), "downbeats":[]}
        ordinary = grid.audit(ref, found, [.07])
        self.assertEqual(ordinary["downbeat"]["point_scores"]["70ms"]["f1"], 0.)
        marked = grid.audit(ref, {**found, "downbeats_available":False}, [.07])
        self.assertEqual(marked["beat"], ordinary["beat"])
        self.assertEqual(marked["downbeat"].get("scoring_status"), "unsupported")
        self.assertEqual(marked["downbeat"].get("reference_count"), 4)
        self.assertNotIn("point_scores", marked["downbeat"])
        self.assertNotIn("no_pulse_false_outputs", marked["downbeat"])

    def test_timing_capability_must_be_boolean_and_consistent_with_outputs(self):
        for change in ({"downbeats_available":False}, {"downbeats_available":"false"},
                       {"beats_available":False}, {"beats_available":3}):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "timing output"):
                grid.audit(control(), {**predicted(),**change}, [.07])

    def test_optional_trace_dates_each_unmatched_and_matched_point(self):
        ref, found = control(), predicted()
        stats = grid.audit(ref, found, [.05, .07], trace_points=True)
        row = stats["downbeat"]["point_scores"]["50ms"]
        self.assertEqual(row["windows"][0], {"bounds": [0, 4], "matched": [[0,0]], "missed_reference": [], "extra_prediction": []})
        self.assertEqual(row["windows"][1]["missed_reference"], [7])
        self.assertEqual(row["windows"][1]["matched"], [[5,5],[9,9]])
        self.assertEqual(stats["beat"]["point_scores"]["70ms"]["windows"][1]["extra_prediction"], [11])
        self.assertNotIn("windows", grid.audit(ref, found, [.05])["beat"]["point_scores"]["50ms"])
        self.assertNotIn(12.5, [v for w in row["windows"] for v in w["extra_prediction"]])

    def test_trace_preserves_cardinality_not_nearest_match_or_cross_window(self):
        ref, found = control(), predicted()
        ref.update(windows={"beat":[[0,4],[4,10]]}, points={"beat":[1,1.08,4]}, uncertain={},no_pulse=[])
        found.update(beats=[.95,1.02,3.999],downbeats=[],downbeats_available=False)
        result = grid.audit(ref,found,[.07],trace_points=True)
        row = result["beat"]["point_scores"]["70ms"]
        self.assertEqual(row["matched"],2)
        self.assertEqual(row["windows"][0]["matched"],[[1,.95],[1.08,1.02]])
        self.assertEqual(row["windows"][0]["extra_prediction"],[3.999])
        self.assertEqual(row["windows"][1]["missed_reference"],[4])
        self.assertEqual(result["downbeat"],{"scoring_status":"unsupported","reference_count":0})

    def test_explicit_silence_cannot_match_a_neighbouring_pulse_or_bridge_the_hold(self):
        # Three predictions touching a short, explicitly silent hold. One is
        # inside, one is exactly at its end, one is beyond the scoring window.
        ref, found = control(), predicted()
        ref.update(windows={"beat":[[0,2]],"downbeat":[[0,2]]},
                   points={"beat":[.99,1.5],"downbeat":[.99]},
                   uncertain={},no_pulse=[[1,1.04]])
        found.update(beats=[1,1.04,1.5,2], downbeats=[1])
        result = grid.audit(ref,found,[.07],trace_points=True)
        for kind, matches in (('beat',1),('downbeat',0)):
            scored = result[kind]["point_scores"]["70ms"]
            self.assertEqual(scored["matched"],matches)
            self.assertEqual(result[kind]["no_pulse_false_outputs"],[1])
            self.assertEqual(scored["windows"][0]["missed_reference"],[.99])
        trace=result['beat']['point_scores']['70ms']['windows'][0]
        self.assertEqual(trace['extra_prediction'],[1,1.04])
        self.assertEqual(trace['matched'],[[1.5,1.5]])
        self.assertEqual(result['beat']['predictions_outside_scored_windows'],1)
        # The half-open end belongs to the resumed region, not the hold.
        ref['points']['beat']=[1.04,1.5]
        self.assertEqual(grid.audit(ref,found,[.07])['beat']['point_scores']['70ms']['matched'],2)
