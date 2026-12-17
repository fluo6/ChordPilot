import copy
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'backend'))
import chordpilot_timing as timing
from chordpilot_chords import chord_symbol_for


class RegisteredQualityTests(unittest.TestCase):
    def cell(self, root, symbol):
        peaks = [{'midi': 48 + root + interval, 'level_db': level}
                 for interval, level in ((0, -8), (4, 0), (7, -10), (10, -9), (14, -12))]
        return {'start': 0., 'end': 1., 'chord': symbol, '_chroma': np.ones(12) / 12,
                'confidence': .8, 'chord_confidence': .8, 'pitch_confidence': .5,
                'evidence': {'spectrum': {'peaks': peaks}}, 'alternatives': [],
                'bass_reference': {'pitch_class': root, 'confidence': .95, 'origin': 'bass'}}

    def test_registered_dominant_seventh_corrects_major_seventh_in_every_key(self):
        for root in range(12):
            with self.subTest(root=root):
                old = chord_symbol_for(root, 'maj9')
                cell = self.cell(root, old)
                cell['detected_chord'] = old
                cell['_stability'] = {'selected_chord': old}
                timing.refine_registered_chord_qualities([cell], np,
                    {'key': chord_symbol_for((root + 5) % 12, ''), 'chord_stability': 'balanced'})
                self.assertEqual(cell['chord'], chord_symbol_for(root, '9'))
                self.assertEqual(cell['evidence']['quality_refinement']['baseline_chord'], old)
                self.assertEqual(cell['detected_chord'], old)
                self.assertEqual(cell['_stability']['selected_chord'], cell['chord'])
                self.assertEqual((cell['start'], cell['end']), (0., 1.))

    def test_disagreeing_root_or_inversion_keeps_baseline(self):
        for symbol in ('F#maj9', 'Cmaj9/E'):
            cell = self.cell(0, symbol)
            timing.refine_registered_chord_qualities([cell], np,
                {'key': 'C', 'chord_stability': 'balanced'})
            self.assertEqual(cell['chord'], symbol)
            self.assertNotIn('quality_refinement', cell['evidence'])

    def test_missing_spectral_evidence_is_an_exact_noop(self):
        cell = self.cell(0, 'Cmaj9')
        cell['evidence'] = {}
        before = copy.deepcopy(cell)
        timing.refine_registered_chord_qualities([cell], np,
            {'key': 'C', 'chord_stability': 'balanced'})
        np.testing.assert_array_equal(cell.pop('_chroma'), before.pop('_chroma'))
        self.assertEqual(cell, before)


if __name__ == '__main__':
    unittest.main()
