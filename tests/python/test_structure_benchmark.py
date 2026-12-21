import importlib.util
import unittest
from pathlib import Path

path = Path(__file__).resolve().parents[2] / 'scripts/testing/structure-benchmark.py'
benchmark = None
if path.exists():
    spec = importlib.util.spec_from_file_location('structure_benchmark',path)
    benchmark = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(benchmark)


class StructureBenchmarkTests(unittest.TestCase):
    def test_process_resources_distinguish_cpu_and_working_set_from_python_heap(self):
        stats = benchmark.process_resources()
        self.assertGreaterEqual(stats['process_cpu_seconds'], 0)
        if stats['peak_process_rss_bytes'] is not None:
            self.assertGreater(stats['peak_process_rss_bytes'], 1024)
            self.assertNotEqual(stats['peak_process_rss_bytes'], stats.get('peak_traced_bytes'))

    def test_native_pre_chorus_label_keeps_its_distinct_role(self):
        reference={'duration':10,'segments':[{'start':0,'end':10,'role':'pre_chorus'}]}
        prediction={'duration':10,'segments':[{'start':0,'end':10,'label':'pre-chorus'}]}
        self.assertEqual(benchmark.evaluate(reference,prediction)['roles']['duration_accuracy'],1.)

    def test_wrong_roles_cannot_pass_with_perfect_boundaries(self):
        reference={'duration':10,'segments':[{'start':0,'end':4,'role':'intro'},{'start':4,'end':10,'role':'verse'}]}
        prediction={'duration':10,'segments':[{'start':0,'end':4,'role':'verse'},{'start':4,'end':10,'role':'chorus'}]}
        result=benchmark.evaluate(reference,prediction)
        self.assertEqual(result['boundaries']['0.5']['f1'],1.)
        self.assertEqual(result.get('roles',{}).get('duration_accuracy'),0.)

    def test_abstaining_roles_reports_coverage_without_inflating_accuracy(self):
        reference={'duration':10,'segments':[{'start':0,'end':4,'role':'intro'},{'start':4,'end':10,'role':'verse'}]}
        prediction={'duration':10,'segments':[{'start':0,'end':4,'role':'intro'},{'start':4,'end':10,'group':'A','role':None}]}
        roles=benchmark.evaluate(reference,prediction).get('roles',{})
        self.assertEqual(roles.get('duration_accuracy'),.4)
        self.assertEqual(roles.get('coverage'),.4)
        self.assertEqual(roles.get('covered_accuracy'),1.)

    def test_recording_hash_mismatch_is_rejected(self):
        reference={'source_hash':'one','duration':10,'segments':[{'start':0,'end':10,'role':'verse'}]}
        prediction={**reference,'source_hash':'two'}
        with self.assertRaisesRegex(ValueError,'Recording content hashes'):
            benchmark.evaluate(reference,prediction)

    def test_boundary_matching_is_one_to_one_and_excludes_song_endpoints(self):
        self.assertIsNotNone(benchmark,'structure evaluator is missing')
        result=benchmark.boundary_metrics([0,5,10],[0,4.7,5.1,10],.5)
        self.assertEqual(result['precision'],.5)
        self.assertEqual(result['recall'],1.)
        self.assertAlmostEqual(result['f1'],2/3)

    def test_group_metric_is_invariant_to_letters_and_reports_one_group_baseline(self):
        self.assertIsNotNone(benchmark,'structure evaluator is missing')
        reference=[{'start':0,'end':3,'group':'A'},{'start':3,'end':6,'group':'B'},{'start':6,'end':9,'group':'A'}]
        prediction=[{**row,'group':{'A':'Z','B':'Y'}[row['group']]} for row in reference]
        self.assertEqual(benchmark.group_metrics(reference,prediction)['f1'],1.)
        result=benchmark.group_metrics(reference,[{'start':0,'end':9,'group':'X'}])
        self.assertAlmostEqual(result['f1'],5/7)

    def test_evaluator_rejects_gaps_and_mismatched_recording_durations(self):
        self.assertIsNotNone(benchmark,'structure evaluator is missing')
        reference={'duration':10,'segments':[{'start':0,'end':10,'group':'A'}]}
        for prediction in ({'duration':11,'segments':[{'start':0,'end':11,'group':'A'}]},
                           {'duration':10,'segments':[{'start':1,'end':10,'group':'A'}]}):
            with self.assertRaises(ValueError):benchmark.evaluate(reference,prediction)

    def test_legacy_template_is_evaluation_only_and_uses_the_same_bar_grid(self):
        reference={'duration':12,'segments':[{'start':0,'end':4,'group':'A'},{'start':4,'end':12,'group':'B'}]}
        prediction={**reference,'bars':[{'start':i} for i in range(12)]}
        result=benchmark.evaluate(reference,prediction)
        self.assertEqual(result.get('legacy_template_boundaries',{}).get('0.5',{}).get('f1'),1.)

    def test_legacy_comparison_distinguishes_reference_and_prediction_grid(self):
        reference={'duration':12,'segments':[{'start':0,'end':4,'group':'A'},{'start':4,'end':12,'group':'B'}]}
        prediction={**reference,'bars':[{'start':i*.75} for i in range(12)]}
        estimated=benchmark.evaluate(reference,prediction)
        reviewed=benchmark.evaluate({**reference,'bar_starts':list(range(12))},prediction)

        self.assertEqual(estimated.get('legacy_template_grid_source'),'prediction')
        self.assertEqual(reviewed.get('legacy_template_grid_source'),'reference')
        self.assertEqual(reviewed['legacy_template_boundaries']['0.5']['f1'],1.)
        self.assertEqual(estimated['legacy_template_boundaries']['0.5']['f1'],0.)
        self.assertEqual(estimated['groups'],reviewed['groups'])

    def test_invalid_explicit_reference_clock_never_silently_borrows_predictions(self):
        reference={'duration':12,'segments':[{'start':0,'end':12,'group':'A'}]}
        prediction={**reference,'bars':[{'start':i} for i in range(12)]}
        for invalid in ([], [0,1,1,3,4], [0,2,1,3,4], [0,True], [-1,2,3], [0,12], [0,float('inf')], 'invalid'):
            with self.subTest(invalid=invalid):
                result=benchmark.evaluate({**reference,'bar_starts':invalid},prediction)
                self.assertIsInstance(result['legacy_template_boundaries'],str)
                self.assertEqual(result.get('legacy_template_grid_source'),'invalid reference')
                self.assertEqual(result['groups']['f1'],1.)

    def test_no_grid_or_invalid_predicted_clock_is_not_a_valid_legacy_result(self):
        reference={'duration':4,'segments':[{'start':0,'end':4}]}
        for prediction,source in ((reference,'unavailable'),({**reference,'bars':[{'start':0},{'start':float('nan')}]},'invalid prediction')):
            with self.subTest(source=source):
                result=benchmark.evaluate(reference,prediction)
                self.assertIsInstance(result['legacy_template_boundaries'],str)
                self.assertEqual(result.get('legacy_template_grid_source'),source)

    def test_partial_reference_does_not_reset_grid_or_count_crop_edges(self):
        ref={'duration':32,'evaluation_window':[10,23],'segments':[
            {'start':10,'end':12,'group':'a'}, {'start':12,'end':20,'group':'b'}, {'start':20,'end':23,'group':'a'}]}
        pred={'duration':32,'bars':[{'start':i} for i in range(32)],'segments':[
            {'start':0,'end':12,'group':'v'}, {'start':12,'end':20,'group':'c'}, {'start':20,'end':32,'group':'v'}]}
        e=benchmark.evaluate(ref,pred)
        self.assertEqual(e['scored_seconds'],13)
        self.assertEqual(e['duration'],32)
        self.assertEqual(e['boundaries']['0.5']['matched'],2)
        self.assertEqual(e['legacy_template_boundaries']['0.5']['matched'],2)
        self.assertEqual(e['legacy_template_groups']['f1'],1.)
        self.assertEqual(e['one_group_boundaries']['0.5']['predicted'],0)
        self.assertEqual(benchmark.evaluate(ref, {'prediction':pred}), e)

    def test_partial_reference_rejects_ambiguous_windows_or_uncovered_reference(self):
        pred={'duration':10,'segments':[{'start':0,'end':10,'group':'a'}]}
        for win in ([0,11],[5,5],[4,3],[-1,8],[False,3],['x',3],[0,float('nan')],[2,5]):
            with self.subTest(win=win), self.assertRaises(ValueError):
                benchmark.evaluate({**pred,'evaluation_window':win,'segments':[{'start':2,'end':4}]},pred)
