import runpy
import unittest
from pathlib import Path

tool = runpy.run_path(str(Path(__file__).resolve().parents[2] /
                          'scripts/testing/melody-contour-sidecar.py'))
assemble = tool['assemble']


def note(start, end, midi=60):
    return dict(start=start, end=end, midi=midi)


class ContourSidecarTests(unittest.TestCase):
    def test_crop_offset_adjacent_boundary_and_low_confidence(self):
        original = [note(1, 1.3), note(1.3, 2, 62)]
        result = assemble(original, [
            (.04, 60., .9, True), (.1, 60.2, .9, True),
            (.27, 61.9, .99, True), (.3, 63., .9, True),
            (.34, 64., .9, True), (.4, None, .1, False), (.6, 62.1, .25, True),
        ], 1, 1, 0, 1, 2)
        self.assertEqual([[(s['time'], s['usable']) for s in n['samples']] for n in result],
                         [[(1.1, True)], [(1.4, False), (1.6, False)]])
        self.assertEqual([(n['start'], n['end'], n['midi']) for n in result],
                         [(1, 1.3, 60), (1.3, 2, 62)])
        self.assertEqual(original, [note(1, 1.3), note(1.3, 2, 62)])

    def test_invalid_or_overlapping_notes_fail_closed(self):
        for events in [[note(0, .6), note(.5, 1)], [note(0, 1.01)], [note(0, 1, True)]]:
            with self.subTest(events=events), self.assertRaisesRegex(ValueError, 'saved note'):
                assemble(events, [], 0, 1, 0, 1, 1)

    def test_duplicate_missing_and_nonfinite_samples_fail_closed(self):
        for frames in [[(.1, 60, .9, True)]*2, [(.1, None, .9, True)],
                       [(.1, 60, float('nan'), True)], [(.1, 60, .2, False)]]:
            with self.subTest(frames=frames), self.assertRaisesRegex(ValueError, 'sample'):
                assemble([note(0, 1)], frames, 0, 1, 0, 1, 1)

    def test_note_with_insufficient_support_keeps_timing_without_samples(self):
        self.assertEqual(assemble([note(.2, .21)], [(.205, 60, .9, True)], 0, 1, 0, 1, 1),
                         [dict(index=0, start=.2, end=.21, midi=60, samples=[])])
