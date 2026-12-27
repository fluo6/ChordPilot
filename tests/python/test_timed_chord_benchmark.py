import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('timed_benchmark',
    Path(__file__).resolve().parents[2] / 'scripts/testing/timed-chord-benchmark.py')
benchmark = importlib.util.module_from_spec(spec)
spec.loader.exec_module(benchmark)


class TimedChordBenchmarkTests(unittest.TestCase):
    def test_reference_extensions_and_altered_fifths_are_not_counted_as_exact(self):
        self.assertTrue(benchmark.agreement('D/F#','Dmaj9/F#')['family'])
        self.assertFalse(benchmark.agreement('D/F#','Dmaj9/F#')['exact'])
        self.assertFalse(benchmark.agreement('Cm7b5','Cm7')['family'])
        self.assertFalse(benchmark.agreement('Gmaj9','G9')['family'])

    def test_duration_weighting_penalizes_uncovered_audio_and_reports_beat_position(self):
        chart = {'bars':[{'start':0,'number':1,'chord_events':[{'start':0,'end':1,'chord':'Cmaj9'}]}],
                 'beat_times':[0,.5,1,1.5], 'tempo':120,'key':'C','analysis_engine':{'options':{}}}
        reference = {'title':'test','source_url':'test','windows':[
            {'start':0,'end':2,'chord':'Cmaj9','split':'calibration'},
            {'start':0,'end':2,'chord':'G','split':'held_out'}],
            'attacked_beats':[{'time':.51,'bar':1,'beat':2}]}
        result = benchmark.evaluate(chart,reference)
        self.assertEqual(result['chords']['calibration']['root_percent'],50)
        self.assertEqual(result['chords']['all']['root_percent'],25)
        self.assertEqual(result['beats']['median_error_ms'],10)
        self.assertEqual(result['beats']['correct_bar_and_beat'],1)


    def test_undefined_extension_cannot_earn_a_plain_chord_or_erase_an_explicit_bass(self):
        with self.assertRaisesRegex(ValueError, 'Unsupported reference'):
            benchmark.agreement('C7alt','C7')
        self.assertFalse(any(benchmark.agreement('C7','C7alt').values()))
        self.assertTrue(benchmark.agreement('C♯M7','D♭maj7/C#')['exact'])
        self.assertFalse(benchmark.agreement('CM','Cm')['exact'])



    def test_overlapping_detections_cannot_return_more_than_one_hundred_percent(self):
        chart = {'bars':[{'start':0,'chord_events':[{'start':0,'end':1,'chord':'C'},
                    {'start':.25,'end':.75,'chord':'C'}]}], 'beat_times':[0],
                 'tempo':120,'key':'C','analysis_engine':{'options':{}}}
        ref={'title':'test','source_url':'test','attacked_beats':[{'time':0,'bar':1,'beat':1}],
             'windows':[{'start':0,'end':1,'chord':'C','split':s} for s in ('calibration','held_out')]}
        with self.assertRaisesRegex(ValueError,'overlap'):
            benchmark.evaluate(chart,ref)

    def test_partial_grades_and_an_abstaining_beat_engine_have_honest_denominators(self):
        chart={'bars':[{'start':0,'number':1,'chord_events':[]}],'beat_times':[],
               'tempo':120,'key':'C','analysis_engine':{'options':{}}}
        ref={'title':'test','source_url':'test','windows':[{'start':0,'end':2,'chord':'C','split':'held_out'}],
             'attacked_beats':[{'time':.5,'bar':1,'beat':2}]}
        r=benchmark.evaluate(chart,ref)
        self.assertIsNone(r['chords']['calibration']['root_percent'])
        self.assertEqual(r['chords']['held_out']['root_percent'],0)
        self.assertEqual(r['beats']['annotated_attacks'],1)
        self.assertEqual(r['beats']['compared_attacks'],0)
        self.assertEqual(r['beats']['correct_bar_and_beat'],0)
        self.assertIsNone(r['beats']['median_error_ms'])
        self.assertIsNone(r['beats']['rows'][0]['detected_beat'])
        ref['attacked_beats']=[]
        self.assertIsNone(benchmark.evaluate(chart,ref)['beats']['max_error_ms'])
        ref['windows'][0]['end']=0
        with self.assertRaisesRegex(ValueError,'reference window'):
            benchmark.evaluate(chart,ref)

if __name__ == '__main__':
    unittest.main()
