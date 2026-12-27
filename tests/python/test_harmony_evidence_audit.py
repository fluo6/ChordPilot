import importlib.util
from pathlib import Path
import unittest

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts/testing/harmony-evidence-audit.py'
spec = importlib.util.spec_from_file_location('harmony_evidence_audit', SCRIPT)
audit = importlib.util.module_from_spec(spec)
spec.loader.exec_module(audit)


class HarmonyEvidenceAuditTests(unittest.TestCase):
    def test_root_bass_function_quality_and_coverage_stay_separate(self):
        ref = {'windows': [{'start': 0, 'end': 1, 'chord': 'Bb7#5', 'split': 'held_out'}]}
        event = lambda start, end, chord: {'start': start, 'end': end, 'chord': chord}
        out = audit.evaluate([event(0, .25, 'Bb7b13'), event(.25, .5, 'Bb7#5/F'),
                              event(.75, 1, 'Gm7/Bb')], ref)
        totals = out['scores']['held_out']
        self.assertEqual(totals['coverage'], .75)
        self.assertEqual(totals['root'], .5)
        self.assertEqual(totals['bass'], .5)
        self.assertEqual(totals['inversion'], .25)
        self.assertEqual(totals['function'], .5)
        self.assertEqual(totals['quality'], .25)
        self.assertEqual(totals['exact'], 0)

    def test_display_carries_are_not_detected_attacks_and_gaps_are_not_transitions(self):
        events = [{'start': 0, 'end': 1, 'chord': 'Db7'}, {'start': 1, 'end': 2, 'chord': 'C#7'},
                  {'start': 2, 'end': 3, 'chord': 'Bmaj7'}, {'start': 4, 'end': 5, 'chord': 'Db7'}]
        result = audit.evaluate(events, {'windows': [], 'transitions': [
            {'time': 2.04, 'before': 'Db7', 'after': 'Bmaj7', 'tolerance_seconds': .05, 'source': 'manual_audio'},
            {'time': 4.00, 'before': 'Bmaj7', 'after': 'Db7', 'tolerance_seconds': .05, 'source': 'manual_audio'},
        ]})
        self.assertEqual(result['boundary_coverage'], {'manual_audio': {'matched': 1, 'total': 2}})
        self.assertAlmostEqual(result['transitions'][0]['signed_error_ms'], -40)
        self.assertIsNone(result['transitions'][1]['found_time'])
        self.assertEqual(audit.evaluate(events, {'windows': []})['boundary_coverage'], {})

    def test_overlapping_events_fail_and_unsupported_reference_is_not_silently_scored(self):
        overlap = [{'start': 0, 'end': 2, 'chord': 'C'}, {'start': 1, 'end': 3, 'chord': 'F'}]
        with self.assertRaisesRegex(ValueError, 'Overlapping'):
            audit.evaluate(overlap, {'windows': []})
        with self.assertRaisesRegex(ValueError, 'Unsupported reference'):
            audit.evaluate([], {'windows': [{'start': 0, 'end': 1, 'chord': 'C7#99'}]})

    def test_nearby_transition_is_not_reused_for_a_second_reference(self):
        result = audit.evaluate([{'start': 0, 'end': 1, 'chord': 'C'}, {'start': 1, 'end': 2, 'chord': 'F'}],
             {'windows': [], 'transitions': [
                {'before': 'C', 'after': 'F', 'time': t, 'tolerance_seconds': .2, 'source': 'approximate_highlight'}
                for t in (.95, 1.06)]})
        self.assertEqual(result['boundary_coverage']['approximate_highlight'], {'matched': 1, 'total': 2})

    def test_unrepresentable_modifiers_are_not_plain_sevenths(self):
        ref = lambda chord: {'windows': [{'start': 0, 'end': 1, 'chord': chord}]}
        event = lambda chord: [{'start': 0, 'end': 1, 'chord': chord}]
        for label in ('C7alt', 'Cmaj7omit3/E', 'Cm7what', 'C7alt/E', 'C7/Ggarbage'):
            with self.subTest(label=label):
                with self.assertRaisesRegex(ValueError, 'Unsupported reference'):
                    audit.evaluate(event('C7'), ref(label))
                row = audit.evaluate(event(label), ref('C7'))['scores']['all']
                self.assertEqual((row['coverage'], row['exact']), (1, 0))
        with self.assertRaisesRegex(ValueError, 'Unsupported reference'):
            audit.evaluate([], {'transitions': [{'time': 1, 'before': 'C7alt', 'after': 'F',
                                                'source': 'control', 'tolerance_seconds': .1}]})

    def test_explicit_aliases_accidentals_and_inversions_keep_their_meaning(self):
        for alias, canonical in (('CM7/E', 'Cmaj7/E'), ('D♭Δ7/F', 'C#maj7/F'),
                                 ('Cmin7/G', 'Cm7/G'), ('Bm(maj7)', 'Bmmaj7'),
                                 ('Bb7(+5)/D', 'A#7#5/D'), ('C69/E', 'C6/9/E'),
                                 ('Bø', 'Bm7b5'), ('CM', 'C')):
            with self.subTest(alias=alias):
                self.assertEqual(audit.expected(alias), audit.expected(canonical))
        self.assertNotEqual(audit.expected('CM7'), audit.expected('Cm7'))
        self.assertNotEqual(audit.expected('C7/G'), audit.expected('C7/E'))

    def test_capital_M_never_collapses_to_minor_for_non_seventh_qualities(self):
        self.assertEqual(audit.expected('CM6'), audit.expected('C6'))
        self.assertEqual(audit.expected('CMadd9'), audit.expected('Cadd9'))
        self.assertEqual(audit.expected('CMIN7'), audit.expected('Cm7'))
        self.assertIsNone(audit.signature('CM11'))  # major eleventh is not in the vocabulary

    def test_scarce_transition_matches_remain_available_for_later_references(self):
        events=[{'start':a,'end':b,'chord':c} for a,b,c in
                [(0,.85,'C'),(.85,.97,'F'),(.97,1.04,'C'),(1.04,2,'F')]]
        ref={'windows':[],'transitions':[{'before':'C','after':'F','time':t,'source':'manual_audio','tolerance_seconds':tol} for t,tol in [(1,.2),(1.2,.17)]]}
        result=audit.evaluate(events,ref)
        self.assertEqual([r['found_time'] for r in result['transitions']],[.85,1.04])
