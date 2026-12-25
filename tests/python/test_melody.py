import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'backend'))
import chordpilot_melody as melody


class MelodyTests(unittest.TestCase):
    def test_ordinary_cli_import_keeps_melody_and_torch_lazy(self):
        result = subprocess.run([sys.executable, '-c',
            "import sys; import chordpilot_cli; assert 'chordpilot_melody' not in sys.modules; assert 'torch' not in sys.modules"],
            cwd=Path(melody.__file__).parent, capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_regions_keep_original_pitch_and_repeated_attacks(self):
        regions = melody.decode_regions([.5, .5, .5, .5], [True, True, False, True], [60.2, 60.1, 0, 72.4], 2)
        notes = []
        melody.append_core(notes, regions, 0, 2)
        self.assertEqual([n['midi'] for n in notes], [60, 60, 72])
        self.assertEqual(notes[0]['pitch_midi'], 60.2)
        self.assertEqual(notes[1]['start'], .5)
        self.assertFalse(regions[2]['voiced'])

    def test_invalid_predictions_fail_instead_of_clamping_or_truncating(self):
        for pitch in [float('nan'), 140]:
            with self.assertRaises(ValueError):
                melody.decode_regions([1], [True], [pitch], 1)
        with self.assertRaisesRegex(ValueError, 'cover'):
            melody.decode_regions([.1], [True], [60], 1)
        with self.assertRaises(ValueError):
            melody.decode_regions([1], [], [60], 1)

    def test_context_joins_a_sustain_but_not_a_reattack(self):
        notes = []
        melody.append_core(notes, [{'start': 0, 'end': 3, 'voiced': True, 'midi': 60, 'pitch_midi': 60., 'source_index': 0}], 0, 2)
        melody.append_core(notes, [{'start': 1, 'end': 3, 'voiced': True, 'midi': 60, 'pitch_midi': 60., 'source_index': 1},
                                   {'start': 3, 'end': 4, 'voiced': True, 'midi': 60, 'pitch_midi': 60., 'source_index': 2}], 2, 4)
        self.assertEqual([(n['start'], n['end']) for n in notes], [(0, 3), (3, 4)])
        self.assertEqual(notes[0]['source_indices'], [0, 1])

    def test_missing_install_has_actionable_error(self):
        with patch.dict(os.environ, {'CHORDPILOT_MELODY_SOURCE': 'missing-model-source', 'CHORDPILOT_MELODY_WEIGHTS': 'missing-model.pt'}):
            with self.assertRaisesRegex(RuntimeError, 'docs/melody-analysis.md'):
                melody.model_files()

    def test_cache_is_source_model_and_language_specific(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {'CHORDPILOT_CACHE_DIR': directory}):
            stem = Path(directory) / 'vocals.wav'; stem.write_bytes(b'voice')
            weights = Path(directory) / 'model.pt'; weights.write_bytes(b'model')
            config = Path(directory) / 'config.yaml'; config.write_text('model: test')
            source = Path(directory) / 'source'; source.mkdir(); (source / 'inference.py').write_text('test')
            prediction = (1., [{'start': 0., 'end': 1., 'voiced': True, 'midi': 60, 'pitch_midi': 60.}],
                          [{'start': 0., 'end': 1., 'midi': 60, 'pitch_midi': 60., 'source_indices': [0]}])
            with patch.object(melody, 'model_files', return_value=(source, weights)), patch.object(melody, 'infer_events', return_value=prediction) as infer:
                first = melody.analyze_melody(str(stem), language='en')
                self.assertFalse(first['cached'])
                self.assertTrue(melody.analyze_melody(str(stem), language='en')['cached'])
                self.assertEqual(infer.call_count, 1)
                saved = Path(directory) / 'melody' / f"{first['fingerprint']}.json"
                saved.write_text('{broken')
                self.assertFalse(melody.analyze_melody(str(stem), language='en')['cached'])
                self.assertEqual(infer.call_count, 2)
                with patch.object(melody, 'infer_events', return_value=(1., [], [{'start': 0, 'end': 1, 'midi': 200}])):
                    with self.assertRaises(ValueError):
                        melody.analyze_melody(str(stem), True, 'en')
                self.assertEqual(json.loads(saved.read_text())['events'][0]['midi'], 60)
                melody.analyze_melody(str(stem), language='zh'); self.assertEqual(infer.call_count, 3)
                stem.write_bytes(b'new vocals')
                melody.analyze_melody(str(stem), language='en'); self.assertEqual(infer.call_count, 4)
                melody.analyze_melody(str(stem), True, 'en'); self.assertEqual(infer.call_count, 5)
                self.assertEqual(first['events'][0]['midi'], 60)

    def test_melody_model_input_mutations_cannot_republish_prior_cache(self):
        for component in ("weights", "config", "source", "new-source"):
            with self.subTest(component=component), tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
                root=Path(directory)
                stem=root/"vocals.wav";stem.write_bytes(b"voice")
                weights=root/"model.pt";weights.write_bytes(b"model-A")
                config=root/"config.yaml";config.write_text("model: A")
                source=root/"source";source.mkdir();script=source/"inference.py";script.write_text("model_A")
                with patch.object(melody,"model_files",return_value=(source,weights)), patch.object(melody,"infer_events",return_value=(1.,[],[])):
                    first=melody.analyze_melody(str(stem))
                prior=root/"melody"/(first["fingerprint"]+".json")
                before=prior.read_bytes()
                def mutate(*args):
                    if component=="new-source":
                        (source/"new.py").write_text("new")
                    else:
                        path={"weights":weights,"config":config,"source":script}[component]
                        stat=path.stat()
                        data=path.read_bytes()
                        path.write_bytes(data[:-1]+b"B")
                        os.utime(path,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                    return 2.,[],[]
                with patch.object(melody,"model_files",return_value=(source,weights)), patch.object(melody,"infer_events",side_effect=mutate):
                    with self.assertRaisesRegex(RuntimeError,"Source changed|Model source changed"):
                        melody.analyze_melody(str(stem),force=True)
                self.assertEqual(prior.read_bytes(),before)

    def test_source_rewrite_during_transcription_preserves_prior_cache(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root = Path(directory)
            stem = root / "vocals.wav"; stem.write_bytes(b"voice")
            weights = root / "model.pt"; weights.write_bytes(b"model")
            (root / "config.yaml").write_text("model: test")
            model = root / "source"; model.mkdir()
            (model / "inference.py").write_text("test")
            with patch.object(melody, "model_files", return_value=(model, weights)):
                with patch.object(melody, "infer_events", return_value=(1., [], [])):
                    first = melody.analyze_melody(str(stem))
                prior = root / "melody" / (first["fingerprint"] + ".json")
                before = prior.read_bytes()
                def replaced(*args):
                    stem.write_bytes(b"other")
                    return 2., [], []
                with patch.object(melody, "infer_events", side_effect=replaced):
                    with self.assertRaisesRegex(RuntimeError, "Source changed"):
                        melody.analyze_melody(str(stem), force=True)
                self.assertEqual(prior.read_bytes(), before)
                self.assertEqual(list(prior.parent.glob("*.json")), [prior])

    def test_syntactically_valid_but_malformed_cached_melody_is_recomputed(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR":directory}):
            root=Path(directory);stem=root/"voice.wav";stem.write_bytes(b"opaque")
            weights=root/"model.pt";weights.write_bytes(b"model")
            (root/"config.yaml").write_text("model: test")
            source=root/"source";source.mkdir();(source/"inference.py").write_text("opaque")
            with patch.object(melody,"model_files",return_value=(source,weights)),patch.object(melody,"infer_events",return_value=(2.,[],[])) as infer:
                good=melody.analyze_melody(str(stem));cached=root/"melody"/(good["fingerprint"]+".json")
                cases=[{"events":["invalid"]},{"events":[None]},{"duration":True},{"duration":10**400},
                       {"events":[{"start":False,"end":1,"midi":60}]},
                       {"events":[{"start":0,"end":1,"midi":True}]},
                       {"events":[{"start":0,"end":1,"midi":60.0}]}]
                for row in cases:
                    with self.subTest(row=row):
                        cached.write_text(json.dumps({**good,**row}))
                        before=infer.call_count
                        result=melody.analyze_melody(str(stem))
                        self.assertFalse(result["cached"])
                        self.assertEqual(infer.call_count,before+1)
                        self.assertEqual(result["events"],[])
                self.assertTrue(melody.analyze_melody(str(stem))["cached"])

    def test_new_melody_cache_receipt_rejects_valid_looking_event_mutation_and_preserves_legacy(self):
        with tempfile.TemporaryDirectory() as directory,patch.dict(os.environ,{"CHORDPILOT_CACHE_DIR":directory}):
            root=Path(directory);stem=root/"voice.wav";stem.write_bytes(b"opaque")
            weights=root/"model.pt";weights.write_bytes(b"model");(root/"config.yaml").write_text("model: test")
            source=root/"source";source.mkdir();(source/"inference.py").write_text("opaque")
            result=(2.,[],[{"start":0,"end":1,"midi":60}])
            with patch.object(melody,"model_files",return_value=(source,weights)),patch.object(melody,"infer_events",return_value=result) as infer:
                first=melody.analyze_melody(str(stem));path=root/"melody"/(first["fingerprint"]+".json")
                receipt=json.loads(path.read_text());self.assertIn("_cache_receipt",receipt)
                changed=json.loads(path.read_text());changed["events"][0]["end"]=.9
                path.write_text(json.dumps(changed));self.assertFalse(melody.analyze_melody(str(stem))["cached"])
                self.assertEqual(infer.call_count,2)
                wrong=json.loads(path.read_text());wrong["_cache_receipt"]["fingerprint"]="other"
                path.write_text(json.dumps(wrong));self.assertFalse(melody.analyze_melody(str(stem))["cached"])
                valid=path.read_bytes()
                replace=Path.replace
                def interrupt(self,target):
                    if Path(target)==path:raise OSError("interrupted publication")
                    return replace(self,target)
                with patch.object(Path,"replace",interrupt),self.assertRaisesRegex(OSError,"interrupted"):
                    melody.analyze_melody(str(stem),force=True)
                self.assertEqual(path.read_bytes(),valid)
                self.assertFalse(list(path.parent.glob("*.tmp")))
                legacy=json.loads(valid);legacy.pop("_cache_receipt");path.write_text(json.dumps(legacy))
                self.assertTrue(melody.analyze_melody(str(stem))["cached"])

    def test_legacy_melody_cache_explicit_metadata_must_match_model_and_request(self):
        with tempfile.TemporaryDirectory() as directory,patch.dict(os.environ,{"CHORDPILOT_CACHE_DIR":directory}):
            root=Path(directory);stem=root/"voice.wav";stem.write_bytes(b"opaque")
            weights=root/"model.pt";weights.write_bytes(b"model");(root/"config.yaml").write_text("model: test")
            source=root/"source";source.mkdir();(source/"inference.py").write_text("opaque")
            with patch.object(melody,"model_files",return_value=(source,weights)),patch.object(melody,"infer_events",return_value=(2.,[],[])):
                good=melody.analyze_melody(str(stem),language="en");path=root/"melody"/(good["fingerprint"]+".json")
                legacy={key:value for key,value in good.items() if key not in ("model","source","language","schema_version")}
                for changes in ({"ok":"yes"},{"model":"different"},{"source":"vocals_lead"},{"language":"zh"},{"schema_version":99}):
                    with self.subTest(changes=changes):
                        path.write_text(json.dumps({**legacy,**changes}))
                        self.assertFalse(melody.analyze_melody(str(stem),language="en")["cached"])
                path.write_text(json.dumps(legacy))
                self.assertTrue(melody.analyze_melody(str(stem),language="en")["cached"])

    def test_stem_or_model_change_during_cache_serialization_preserves_prior(self):
        for component in ("stem","weights","config","source"):
            with self.subTest(component=component),tempfile.TemporaryDirectory() as directory,patch.dict(os.environ,{"CHORDPILOT_CACHE_DIR":directory}):
                root=Path(directory);stem=root/"voice.wav";stem.write_bytes(b"opaque-A")
                weights=root/"model.pt";weights.write_bytes(b"model-A")
                config=root/"config.yaml";config.write_text("model: A")
                source=root/"source";source.mkdir();script=source/"inference.py";script.write_text("opaque-A")
                with patch.object(melody,"model_files",return_value=(source,weights)),patch.object(melody,"infer_events",return_value=(2.,[],[])):
                    good=melody.analyze_melody(str(stem));final=root/"melody"/(good["fingerprint"]+".json");prior=final.read_bytes()
                    dump=json.dump
                    def mutate(*args,**kwargs):
                        result=dump(*args,**kwargs)
                        path={"stem":stem,"weights":weights,"config":config,"source":script}[component]
                        stat=path.stat();path.write_bytes(path.read_bytes()[:-1]+b"B");os.utime(path,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                        return result
                    with patch.object(melody.json,"dump",side_effect=mutate),self.assertRaisesRegex(RuntimeError,"Source changed"):
                        melody.analyze_melody(str(stem),force=True)
                    self.assertEqual(final.read_bytes(),prior)
                    self.assertFalse(list(final.parent.glob("*.tmp")))

    def test_silence_does_not_initialize_the_model(self):
        import numpy as np
        with patch.object(melody, 'load_audio', return_value=(np.zeros(44100), 44100)):
            duration, regions, events = melody.infer_events(Path('silent.wav'), Path('missing-source'), Path('missing-weights'), 'auto')
        self.assertEqual(duration, 1)
        self.assertEqual(events, [])
        self.assertEqual(regions, [])


if __name__ == '__main__':
    unittest.main()
