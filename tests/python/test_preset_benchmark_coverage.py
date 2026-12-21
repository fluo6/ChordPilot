"""Regression gates for the benchmark report, not changes to recognition."""
import ast
import importlib.util
import re
import sys
from pathlib import Path
import unittest
from unittest.mock import patch


def load_benchmark():
    path = Path(__file__).resolve().parents[2] / 'scripts/testing/preset-reference-benchmark.py'
    spec = importlib.util.spec_from_file_location('presets_coverage_test', path)
    module = importlib.util.module_from_spec(spec)
    # This performance benchmark caches decoded audio. Restore monkeypatches so
    # merely importing it here cannot change later product tests.
    with patch.object(sys, "path", [str(path.parents[2] / "backend"), *sys.path]):
        import chordpilot_analysis, chordpilot_study
    with patch.object(chordpilot_study, 'load_audio'), patch.object(chordpilot_analysis, 'load_audio'):
        spec.loader.exec_module(module)
    return module


class PresetReportTests(unittest.TestCase):
    def test_every_renderer_preset_has_identical_benchmark_settings(self):
        renderer = Path(__file__).resolve().parents[2] / 'src/renderer/shell.js'
        table = renderer.read_text(encoding='utf-8').split('const ANALYSIS_PRESETS = {', 1)[1].split('\n};', 1)[0]
        rows = re.findall(r'^  (\w+): \{\n.*?^    options: (\{[^{}]*\})', table, flags=re.M | re.S)
        self.assertTrue(rows, 'Renderer preset source format changed')
        expected = {
            name: ast.literal_eval(re.sub(r'\b([a-z_]+)(?=\s*:)', r"'\1'", literal))
            for name, literal in rows
        }
        self.assertEqual(load_benchmark().PRESETS, expected)

    def test_full_timeline_reports_processed_vs_scored_duration_and_uncovered_gaps(self):
        m = load_benchmark()
        result = {'tempo': 120, 'key': 'C', 'duration': 9, 'bars': [{'chord_events': [
            {'start': 1, 'end': 2, 'chord': 'C'}, {'start': 5, 'end': 6, 'chord': 'G'}]}]}
        with patch.object(m, 'estimate_high_quality_from_stems', return_value=result):
            actual = m.timeline_result(Path('mix.wav'), {}, [{'start': 1, 'end': 3, 'chord': 'C'}], {})
        self.assertEqual(actual['processed_seconds'], 9)
        self.assertEqual(actual['scored_seconds'], 2)
        self.assertEqual(actual['covered_scored_seconds'], 1)
        self.assertEqual(actual['scores']['root'], .5)  # do not drop the silent gap

    def test_overlapping_events_are_not_reported_as_extra_correct_seconds(self):
        m = load_benchmark()
        result = {'duration': 9, 'tempo': 120, 'key': 'C', 'bars': [{'chord_events': [
            {'start': 1, 'end': 3, 'chord': 'C'}, {'start': 2, 'end': 4, 'chord': 'G'}]}]}
        with patch.object(m, 'estimate_high_quality_from_stems', return_value=result):
            with self.assertRaisesRegex(ValueError, 'double-count'):
                m.timeline_result(Path('mix.wav'), {}, [{'start': 1, 'end': 3, 'chord': 'C'}], {})

    def test_extra_songs_are_opt_in_evaluation_sources_not_default_training_cases(self):
        m = load_benchmark()
        self.assertIn('sir-duke', m.AUDIO)
        self.assertIn('promises-molina', m.AUDIO)
        self.assertEqual(set(m.DEFAULT_CASES), {'gravity','hero','overjoyed','september','virtual-insanity'})
        w = [{'start': 1, 'end': 3, 'chord': 'C'}]
        self.assertEqual(m.reference_windows({'chord_windows': w}), w)
        self.assertEqual(m.reference_windows({'windows': w}), w)

    def test_unsupported_reference_and_prediction_never_receive_exact_credit(self):
        m = load_benchmark()
        for invalid, plain in (('C7alt', 'C7'), ('C7alt/E', 'C7/E'), ('Am7omit5', 'Am7')):
            with self.subTest(invalid=invalid):
                with self.assertRaisesRegex(ValueError, 'Unsupported reference'):
                    m.matches(invalid, plain)
                self.assertFalse(m.matches(plain, invalid)['exact'])
        for alias, canonical in (('D♭Δ7/F', 'C#maj7/F'), ('C69/G', 'C6/9/G'),
                                 ('Bb7(+5)/D', 'A#7#5/D'), ('Cmin7/G', 'Cm7/G')):
            with self.subTest(alias=alias):
                self.assertTrue(m.matches(alias, canonical)['exact'])
        self.assertFalse(m.matches('CM7/E', 'Cm7/E')['exact'])
        self.assertFalse(m.matches('C7/D', 'C7/F')['exact'])


    def test_explicit_major_sixth_is_a_lossless_alias_but_additions_remain_unsupported(self):
        m = load_benchmark()
        self.assertTrue(m.matches('C#maj6', 'Db6')['exact'])
        self.assertTrue(m.matches('C#maj6/E#', 'Db6/F')['exact'])
        for unsupported in ('C#maj6(#9)/E', 'C#maj6omit5'):
            with self.assertRaisesRegex(ValueError, 'Unsupported reference'):
                m.matches(unsupported, 'Db6')

    def test_double_accidental_reference_is_lossless_but_mixed_accidentals_remain_invalid(self):
        m = load_benchmark()
        # Publisher JazzSAMBA track 12 includes Bbb7b5; pitch-class A, same altered fifth.
        self.assertTrue(m.matches('Bbb7b5', 'A7b5')['exact'])
        self.assertTrue(m.matches('F##7/Cbb', 'G7/Bb')['exact'])
        self.assertFalse(m.matches('Bbb7b5', 'A7b13')['exact'])
        for invalid in ('C#b7', 'C###7', 'Bbbb7', 'Bbb7alt'):
            with self.assertRaisesRegex(ValueError, 'Unsupported reference'):
                m.matches(invalid, 'C7')

    def test_unsupported_reference_in_gap_still_fails(self):
        m = load_benchmark()
        empty = {'duration': 4, 'tempo': 120, 'key': 'C', 'bars': []}
        with patch.object(m, 'estimate_high_quality_from_stems', return_value=empty):
            with self.assertRaisesRegex(ValueError, 'Unsupported reference'):
                m.timeline_result(Path('mix.wav'), {}, [{'start': 1, 'end': 2, 'chord': 'C7alt'}], {})
