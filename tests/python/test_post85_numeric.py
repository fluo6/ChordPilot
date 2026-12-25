import sys
import unittest
from pathlib import Path
from xml.etree import ElementTree as ET
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'backend'))
from chordpilot_common import normalize_analysis_options, clamp_number
from chordpilot_study import validate_range
from chordpilot_export import chart_bar_end, render_musicxml, render_txt, write_csv
import tempfile

class MalformedNumbers(unittest.TestCase):
    def test_nonfinite_analysis_options_do_not_silently_clamp_to_extremes(self):
        baseline = normalize_analysis_options()
        for invalid in [float('nan'), float('inf'), -float('inf'), 10**400, -(10**400)]:
            for field in ['analysis_start', 'beat_offset', 'min_bpm', 'max_bpm', 'chroma_low_hz', 'bar_phase', 'tail_reduction', 'tail_half_life', 'overtone_weighting']:
                with self.subTest(invalid=str(invalid)[:30], field=field):
                    self.assertEqual(normalize_analysis_options({field: invalid}), baseline)
        self.assertEqual(clamp_number('12.5', 3, 0, 20),12.5)
        self.assertEqual(clamp_number(40,3,0,20),20)

    def test_study_rejects_overflow_as_validation_error(self):
        for args in [(10**400,1,2), (0,10**400,2), (0,1,10**400)]:
            with self.assertRaisesRegex(ValueError,'valid start and end'):
                validate_range(*args)
        self.assertEqual(validate_range(.1,.2,3),(.1,.2))

    def test_bad_saved_beat_numbers_do_not_break_interchange(self):
        chart = {'title':'Boundary exercise','time_signature':'4/4','tempo':120,'duration':2,
                 'bars':[{'number':1,'start':0,'chord':'C','chord_events':[
                     {'start':0,'end':.5,'chord':'C'},{'start':.5,'end':2,'chord':'G'}]}],
                 'beat_times':[0,.5,1,1.5]}
        baseline_xml = render_musicxml(chart)
        baseline_txt = render_txt(chart)
        with tempfile.TemporaryDirectory() as temp:
            dest = Path(temp)/'test.csv'
            write_csv(chart,dest)
            baseline_csv = dest.read_bytes()
            for invalid in [float('nan'), float('inf'), -float('inf'), 10**400, -(10**400), 'bad', True]:
                broken={**chart,'beat_times':[*chart['beat_times'],invalid]}
                with self.subTest(invalid=str(invalid)[:30]):
                    self.assertEqual(render_musicxml(broken),baseline_xml)
                    self.assertEqual(render_txt(broken),baseline_txt)
                    write_csv(broken,dest)
                    self.assertEqual(dest.read_bytes(),baseline_csv)

    def test_huge_tempo_is_not_emitted_as_musicxml(self):
        chart={'duration':2,'time_signature':'4/4','bars':[{'start':0,'chord':'C'}]}
        for invalid in [10**400,-(10**400),float('nan'),float('inf')]:
            root=ET.fromstring(render_musicxml({**chart,'tempo':invalid}))
            self.assertIsNone(root.find('.//metronome'))
            self.assertIsNone(root.find('.//sound'))

    def test_booleans_and_malformed_durations_fail_closed(self):
        baseline = normalize_analysis_options()
        for flag in (True, False):
            self.assertEqual(normalize_analysis_options({'min_bpm': flag, 'analysis_start': flag, 'tail_reduction': flag}), baseline)
            with self.assertRaisesRegex(ValueError, 'valid start and end'):
                validate_range(flag, 2, 3)
            with self.assertRaisesRegex(ValueError, 'valid start and end'):
                validate_range(0, flag, 3)
        for bad in (10**400, float('nan'), float('inf'), 'bad', True):
            self.assertEqual(chart_bar_end({'duration': bad, 'bars': []}, 0), 0.0)

if __name__=='__main__':
    unittest.main()
