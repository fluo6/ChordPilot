import importlib.util
import json
from pathlib import Path
import unittest

mod = Path(__file__).resolve().parents[2] / 'scripts' / 'testing' / 'performed-harmony-boundaries.py'
spec = importlib.util.spec_from_file_location('performed_harmony_boundaries', mod)
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)


class BoundaryTests(unittest.TestCase):
    def test_real_targets_do_not_bridge_unlabelled_beats(self):
        fixture = mod.parents[2] / 'tests/fixtures/chord-references/promises-molina.json'
        targets = tool.targets_from_promises(json.loads(fixture.read_text(encoding='utf8')))
        self.assertEqual([(t['bar'], t['beat']) for t in targets],
                         [(bar, beat) for bar in (2, 6, 10) for beat in (2, 3, 4)])


    def test_uncertainty_early_late_missing_extra_not_relabelled(self):
        targets = [{'time':t, 'uncertainty':.04} for t in (1.,2.,3.,4.)]
        rows = tool.compare(targets,[.9,1.01,2.12,2.87,9.],.16)
        self.assertEqual([r['state'] for r in rows],['within_uncertainty','late','early','missed'])
        self.assertEqual(rows[0]['additional_candidates'],[.9])
        self.assertAlmostEqual(rows[1]['distance_outside_uncertainty_ms'],80)
        self.assertNotIn(9.,sum((r['additional_candidates'] for r in rows),[]))
    def test_ambiguous_scoring_neighbourhoods_rejected(self):
        with self.assertRaises(ValueError):
            tool.compare([{'time':1,'uncertainty':.04},{'time':1.1,'uncertainty':.04}],[],.1)
    def test_same_chord_joined_but_gap_not_silently_bridged(self):
        evs=[{'start':0,'end':1,'chord':'A'},{'start':1,'end':2,'chord':'A'},{'start':2,'end':3,'chord':'Bb'},{'start':4,'end':5,'chord':'C'}]
        self.assertEqual(tool.changes(evs),[2])
    def test_incomplete_or_overlapping_chart_refused(self):
        for evs in [[{'start':1.,'end':1.,'chord':'C'}],[{'start':0,'end':2,'chord':'A'},{'start':1,'end':3,'chord':'C'}]]:
            with self.assertRaises(ValueError):
                tool.changes(evs)
    def test_repeated_label_does_not_become_harmonic_onset(self):
        ref={'timing_uncertainty_seconds':.04,'attacked_beats':[{'time':1.,'bar':1,'beat':1},{'time':2.,'bar':1,'beat':2}], 'windows':[{'bar':1,'beat':1,'start':1.1,'end':1.9,'chord':'Cm'},{'bar':1,'beat':2,'start':2.1,'end':2.8,'chord':'Cm'}]}
        self.assertEqual(tool.targets_from_promises(ref),[])
    def test_bad_candidate_or_uncertainty_refused(self):
        for bad in [float('nan'),float('inf'),-1]:
            with self.assertRaises(ValueError):tool.compare([{'time':1,'uncertainty':.04}],[bad],.15)
        with self.assertRaises(ValueError):tool.compare([{'time':1,'uncertainty':.2}],[],.15)

    def test_unrelated_synthetic_chart_or_wrong_audio_not_accepted(self):
        self.assertFalse(tool.bound_chart('invalid', 'other-chart', {}))
        self.assertFalse(tool.bound_chart(tool.PREFIX_FILE_HASH, tool.SAVED_SESSION_HASH, {}))
        self.assertTrue(tool.bound_chart(tool.PCM_FILE_HASH, tool.SAVED_SESSION_HASH, {}))
        self.assertTrue(tool.bound_chart(tool.PREFIX_FILE_HASH, 'new-chart', {'source_sha256':tool.PREFIX_FILE_HASH}))
    def test_fragmented_or_out_of_range_coverage_is_not_a_miss(self):
        targets=[{'time':1.,'uncertainty':.04},{'time':3.,'uncertainty':.04}]
        evs=[{'start':0.,'end':.97,'chord':'C'},{'start':1.05,'end':2.,'chord':'D'}]
        got=tool.score_chart(targets,evs,.16)
        self.assertEqual([r['state'] for r in got],['unscored_gap','unscored_gap'])
    def test_enharmonic_respell_does_not_create_boundary(self):
        evs=[{'start':0.,'end':1.,'chord':'C#7/B'},{'start':1.,'end':2.,'chord':'Db7/B'}]
        self.assertEqual(tool.changes(evs),[])

    def test_unknown_alteration_not_normalized_to_plain_seventh_or_matching_minor(self):
        events=[{'start':i,'end':i+1,'chord':s} for i,s in enumerate(['C7alt','C7','CM','Cm','Bø7','Bm7b5/B'])]
        self.assertEqual(tool.changes(events),[1,2,3,4])
