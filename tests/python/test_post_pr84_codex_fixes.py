import math
import unittest

from chordpilot_lyrics import _lyric_interval, clamp_time
from chordpilot_melody_bends import _number as bends_number
from chordpilot_midi import _number as midi_number
from chordpilot_saved_click import _valid as click_valid


class PostPr84CodexFixesTests(unittest.TestCase):
    def test_lyric_clamp_and_interval_handle_nan_and_overflow_ints(self):
        self.assertEqual(clamp_time(float("nan"), 180.0), 0.0)
        self.assertEqual(clamp_time(float("inf"), 180.0), 0.0)
        self.assertEqual(clamp_time(-float("inf"), 180.0), 0.0)
        self.assertEqual(_lyric_interval(1.0, float("nan"), 180.0), (1.0, 1.05))
        self.assertIsNone(_lyric_interval(float("nan"), 1.0, 10.0004))
        self.assertIsNone(_lyric_interval(10**400, 10**400 + 1, 10.0))
        self.assertEqual(_lyric_interval(0.5, 1.2, 10.0), (0.5, 1.2))

    def test_numeric_guards_reject_huge_json_integers_without_overflow(self):
        huge = 10**400
        self.assertFalse(bends_number(huge))
        self.assertFalse(bends_number(-huge))
        self.assertFalse(midi_number(huge))
        self.assertFalse(midi_number(-huge))
        self.assertFalse(click_valid(huge))
        self.assertFalse(click_valid(-huge))
        self.assertTrue(bends_number(1.5))
        self.assertTrue(midi_number(42))
        self.assertTrue(click_valid(0.0))


if __name__ == "__main__":
    unittest.main()
