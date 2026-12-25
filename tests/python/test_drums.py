import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

sys.path.insert(0, str(Path(__file__).absolute().parents[2] / 'backend'))
import chordpilot_drums as drums


class DrumTests(unittest.TestCase):
    def test_simultaneous_hits_keep_classes_and_raw_times(self):
        activations = np.zeros((1, 100, 5))
        activations[0, 12, 0] = .9
        activations[0, 12, 3] = .8
        events = drums.events_from_peaks({35: [.12], 42: [.12], 38: [float('nan'), 1.2]}, activations, 1)
        self.assertEqual([(e['time'], e['instrument']) for e in events], [(.12, 'kick'), (.12, 'hihat')])
        self.assertEqual(events[0]['score'], .9)

    def test_cached_events_skip_model_and_changed_stem_invalidates(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'CHORDPILOT_CACHE_DIR': directory}):
            stem = Path(directory) / 'drums.wav'
            stem.write_bytes(b'first')
            weights = Path(directory) / 'weights.pth'
            weights.write_bytes(b'weights')
            with patch.object(drums, 'model_weights', return_value=weights), patch.object(drums, 'infer_events', return_value=(2., [{'time': .25, 'instrument': 'snare', 'score': .8}])) as infer:
                first = drums.analyze_drums(str(stem))
                second = drums.analyze_drums(str(stem))
                self.assertFalse(first['cached'])
                self.assertTrue(second['cached'])
                self.assertEqual(infer.call_count, 1)
                stem.write_bytes(b'changed stem')
                self.assertFalse(drums.analyze_drums(str(stem))['cached'])
                self.assertEqual(infer.call_count, 2)
                self.assertFalse(drums.analyze_drums(str(stem), force=True)['cached'])
                self.assertEqual(infer.call_count, 3)

    def test_wrong_fingerprint_and_malformed_cached_drum_events_are_misses(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root=Path(directory)
            stem=root/"drums.wav"; stem.write_bytes(b"audio")
            weights=root/"weights.pth"; weights.write_bytes(b"weights")
            prediction=(2.,[{"time":.25,"instrument":"snare","score":.8}])
            with patch.object(drums,"model_weights",return_value=weights), patch.object(drums,"infer_events",return_value=prediction) as infer:
                first=drums.analyze_drums(str(stem))
                prior=root/"drums"/(first["fingerprint"]+".json")
                for damaged in ([1], {**first,"fingerprint":"different"},
                                {**first,"events":[{"time":9,"instrument":"snare","score":.8}]},
                                {**first,"events":[{"time":.25,"instrument":"unknown","score":.8}]},
                                {**first,"duration":10**400},
                                {**first,"events":[{"time":.25,"instrument":"snare","score":10**400}]}):
                    with self.subTest(damaged=damaged):
                        prior.write_text(json.dumps(damaged))
                        fresh=drums.analyze_drums(str(stem))
                        self.assertFalse(fresh["cached"])
                        self.assertEqual(fresh["fingerprint"], first["fingerprint"])
                        self.assertEqual(fresh["events"], first["events"])
                self.assertTrue(drums.analyze_drums(str(stem))["cached"])
                self.assertEqual(infer.call_count,7)

    def test_new_drum_cache_receipt_rejects_valid_looking_event_mutation_and_preserves_legacy(self):
        with tempfile.TemporaryDirectory() as directory,patch.dict(os.environ,{"CHORDPILOT_CACHE_DIR":directory}):
            root=Path(directory);stem=root/"drum.wav";stem.write_bytes(b"opaque")
            weights=root/"model.pth";weights.write_bytes(b"weights")
            result=(2.,[{"time":.25,"instrument":"snare","score":.8}])
            with patch.object(drums,"model_weights",return_value=weights),patch.object(drums,"infer_events",return_value=result) as infer:
                first=drums.analyze_drums(str(stem));path=root/"drums"/(first["fingerprint"]+".json")
                receipt=json.loads(path.read_text());self.assertIn("_cache_receipt",receipt)
                changed=json.loads(path.read_text());changed["events"][0]["time"]=.3
                path.write_text(json.dumps(changed))
                self.assertFalse(drums.analyze_drums(str(stem))["cached"])
                self.assertEqual(infer.call_count,2)
                wrong=json.loads(path.read_text());wrong["_cache_receipt"]["fingerprint"]="other"
                path.write_text(json.dumps(wrong));self.assertFalse(drums.analyze_drums(str(stem))["cached"])
                valid=path.read_bytes()
                replace=Path.replace
                def interrupt(self,target):
                    if Path(target)==path:raise OSError("interrupted publication")
                    return replace(self,target)
                with patch.object(Path,"replace",interrupt),self.assertRaisesRegex(OSError,"interrupted"):
                    drums.analyze_drums(str(stem),force=True)
                self.assertEqual(path.read_bytes(),valid)
                self.assertFalse(list(path.parent.glob("*.tmp")))
                legacy=json.loads(valid);legacy.pop("_cache_receipt");path.write_text(json.dumps(legacy))
                self.assertTrue(drums.analyze_drums(str(stem))["cached"])

    def test_source_or_weights_change_during_cache_serialization_preserves_prior(self):
        for component in ("stem","weights"):
            with self.subTest(component=component),tempfile.TemporaryDirectory() as directory,patch.dict(os.environ,{"CHORDPILOT_CACHE_DIR":directory}):
                root=Path(directory);stem=root/"drum.wav";stem.write_bytes(b"opaque-A")
                weights=root/"model.pth";weights.write_bytes(b"model-A")
                with patch.object(drums,"model_weights",return_value=weights),patch.object(drums,"infer_events",return_value=(2.,[])):
                    good=drums.analyze_drums(str(stem));final=root/"drums"/(good["fingerprint"]+".json");prior=final.read_bytes()
                    dump=json.dump
                    def mutate(*args,**kwargs):
                        result=dump(*args,**kwargs)
                        path={"stem":stem,"weights":weights}[component]
                        stat=path.stat();path.write_bytes(path.read_bytes()[:-1]+b"B");os.utime(path,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                        return result
                    with patch.object(drums.json,"dump",side_effect=mutate),self.assertRaisesRegex(RuntimeError,"Source changed"):
                        drums.analyze_drums(str(stem),force=True)
                    self.assertEqual(final.read_bytes(),prior)
                    self.assertFalse(list(final.parent.glob("*.tmp")))

    def test_drum_weights_change_during_inference_does_not_rewrite_prior_review(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root=Path(directory); stem=root/"drums.wav";stem.write_bytes(b"audio")
            weights=root/"weights.pth";weights.write_bytes(b"model-A")
            with patch.object(drums,"model_weights",return_value=weights), patch.object(drums,"infer_events",return_value=(1.,[])):
                result=drums.analyze_drums(str(stem))
            prior=root/"drums"/(result["fingerprint"]+".json")
            before=prior.read_bytes();stat=weights.stat()
            def mutated(*args):
                weights.write_bytes(b"model-B")
                os.utime(weights,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                return 2.,[]
            with patch.object(drums,"model_weights",return_value=weights), patch.object(drums,"infer_events",side_effect=mutated):
                with self.assertRaisesRegex(RuntimeError,"Source changed"):
                    drums.analyze_drums(str(stem),force=True)
            self.assertEqual(prior.read_bytes(),before)

    def test_source_rewrite_during_transcription_cannot_replace_cached_evidence(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root = Path(directory)
            stem = root / "drums.wav"; stem.write_bytes(b"first")
            weights = root / "weights.pth"; weights.write_bytes(b"weights")
            with patch.object(drums, "model_weights", return_value=weights):
                with patch.object(drums, "infer_events", return_value=(1., [])):
                    first = drums.analyze_drums(str(stem))
                prior = root / "drums" / (first["fingerprint"] + ".json")
                before = prior.read_bytes()
                def replaced(*args):
                    stem.write_bytes(b"other")
                    return 2., []
                with patch.object(drums, "infer_events", side_effect=replaced):
                    with self.assertRaisesRegex(RuntimeError, "Source changed"):
                        drums.analyze_drums(str(stem), force=True)
                self.assertEqual(prior.read_bytes(), before)
                self.assertEqual(list(prior.parent.glob("*.json")), [prior])

    def test_missing_weights_fail_instead_of_using_random_model(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'CHORDPILOT_DRUM_WEIGHTS': str(Path(directory) / 'missing.pth')}):
            with self.assertRaisesRegex(RuntimeError, 'weights'):
                drums.model_weights()

    def test_silence_returns_no_hits_without_loading_network(self):
        with patch('chordpilot_drums.load_audio', return_value=(np.zeros(44100), 44100)):
            duration, events = drums.infer_events(Path('silent.wav'), Path('unused.pth'))
        self.assertEqual(duration, 1)
        self.assertEqual(events, [])


if __name__ == '__main__':
    unittest.main()
