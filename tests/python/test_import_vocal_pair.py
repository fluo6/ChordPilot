import hashlib
import json
import shutil
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import numpy as np
from scipy.io import wavfile

CLI = Path(__file__).resolve().parents[2] / "scripts/experimental/import-vocal-pair.py"


def sha(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()


class ImportVocalPairTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.source = self.root / "registered-vocals.wav"
        self.session = self.root / "old.chordpilot-session.json"
        self.out = self.root / "new"
        self.stems = self.root / "prepared/stems"
        self.stems.mkdir(parents=True)
        self.roles = ("vocals_lead", "vocals_backing")
        frames = 4410
        self.samples = np.linspace(-.25, .25, frames, dtype="float32")
        wavfile.write(self.source, 44100, self.samples)
        self.doc = {"audio": {"path": str(self.source)}, "chart": {"custom": [42], "stems": {
            "ok": True, "stems": [{"name": "vocals", "path": str(self.source)}],
            "extra_stems": [{"name": "guitar", "path": str(self.source)}]}}}
        self.session.write_text(json.dumps(self.doc))
        self.manifest = {"schema": 1, "estimate": True, "source_role": "vocals", "source": {
            "sha256": sha(self.source), "frames": frames, "sample_rate": 44100, "channels": 1}, "stems": {}}
        for role in self.roles:
            wav = self.stems / f"{role}.wav"
            wavfile.write(wav, 44100, self.samples * .5)
            self.manifest["stems"][role] = {"file": wav.name, "sha256": sha(wav)}

    def run_cli(self):
        (self.stems / "manifest.json").write_text(json.dumps(self.manifest))
        return subprocess.run([sys.executable, str(CLI), str(self.session), str(self.stems.parent), str(self.out)],
                              capture_output=True, text=True)

    def test_import_creates_new_session_and_preserves_existing_mix(self):
        before = {p: sha(p) for p in [self.source, self.session, *self.stems.glob("*.wav")]}
        result = self.run_cli()
        self.assertEqual(result.returncode, 0, result.stderr)
        saved = json.loads(next(self.out.glob("*.chordpilot-session.json")).read_text())
        self.assertEqual(saved["chart"]["custom"], [42])
        self.assertEqual(saved["chart"]["stems"]["stems"], self.doc["chart"]["stems"]["stems"])
        extra = saved["chart"]["stems"]["extra_stems"]
        self.assertEqual(extra[0], self.doc["chart"]["stems"]["extra_stems"][0])
        for role, row in zip(self.roles, extra[1:]):
            self.assertEqual(row["name"], role)
            self.assertIn(row["role"], ("lead_vocal", "backing_vocal"))
            self.assertEqual(Path(row["path"]).parent, self.out / "stems")
            self.assertEqual(sha(Path(row["path"])), self.manifest["stems"][role]["sha256"])
            self.assertEqual(row["content_sha256"], self.manifest["stems"][role]["sha256"])
        self.assertEqual(before, {p: sha(p) for p in before})
        rerun = self.run_cli()
        self.assertNotEqual(rerun.returncode, 0)
        self.assertIn("already exists", rerun.stderr)

    def test_rejects_pair_not_derived_from_registered_source(self):
        wavfile.write(self.source, 44100, -self.samples)
        result = self.run_cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("registered combined vocals", result.stderr)
        self.assertFalse(self.out.exists())

    def test_rejects_wrong_wav_clock_even_with_matching_checksum(self):
        wav = self.stems / "vocals_lead.wav"
        wavfile.write(wav, 48000, self.samples * .5)
        self.manifest["stems"]["vocals_lead"]["sha256"] = sha(wav)
        result = self.run_cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("clock", result.stderr)
        self.assertFalse(self.out.exists())

    def test_rejects_changed_wav_and_non_reconstructing_pair(self):
        wav = self.stems / "vocals_lead.wav"
        wavfile.write(wav, 44100, self.samples * .25)
        result = self.run_cli()
        self.assertIn("checksum", result.stderr)
        self.assertFalse(self.out.exists())
        self.manifest["stems"]["vocals_lead"]["sha256"] = sha(wav)
        result = self.run_cli()
        self.assertIn("reconstruct", result.stderr)
        self.assertFalse(self.out.exists())

    def test_refuses_existing_role_instead_of_overwriting(self):
        self.doc["chart"]["stems"]["extra_stems"].append({"name": "vocals_lead", "path": str(self.source)})
        self.session.write_text(json.dumps(self.doc))
        result = self.run_cli()
        self.assertIn("already contains", result.stderr)
        self.assertFalse(self.out.exists())

    def test_product_backend_imports_the_same_files_without_running_generator(self):
        (self.stems / "manifest.json").write_text(json.dumps(self.manifest))
        packaged_backend = self.root / "app/backend"
        shutil.copytree(CLI.parents[2] / "backend", packaged_backend, ignore=shutil.ignore_patterns("__pycache__"))
        cli = packaged_backend / "chordpilot.py"
        self.assertFalse((packaged_backend.parent / "scripts").exists())
        result = subprocess.run([sys.executable, str(cli), "import-vocal-pair", str(self.session),
                                 str(self.stems.parent), str(self.out)], capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        saved = Path(json.loads(result.stdout)["path"])
        self.assertEqual(saved.parent, self.out)
        self.assertEqual(sha(self.out / "stems/vocals_lead.wav"), self.manifest["stems"]["vocals_lead"]["sha256"])
        self.assertEqual(json.loads(self.session.read_text()), self.doc)

    def test_late_session_change_before_publication_leaves_no_vocal_copy(self):
        import chordpilot_vocal_pair
        (self.stems / "manifest.json").write_text(json.dumps(self.manifest))
        before = self.session.read_bytes()
        source_before = sha(self.source)
        def change_after_serialization():
            if (self.out / ".session-incomplete").exists():
                self.session.write_bytes(before+b" ")
        with self.assertRaisesRegex(ValueError,"session changed"):
            chordpilot_vocal_pair.import_pair(self.session,self.stems.parent,self.out,cancel_check=change_after_serialization)
        self.assertFalse(self.out.exists())
        self.assertEqual(self.session.read_bytes(),before+b" ")
        self.assertEqual(sha(self.source),source_before)

    def test_rejects_replaced_combined_vocals_even_when_new_pair_matches_replacement(self):
        self.doc["chart"]["stems"]["stems"][0]["content_sha256"] = sha(self.source)
        self.session.write_text(json.dumps(self.doc))
        wavfile.write(self.source, 44100, -self.samples)
        self.manifest["source"]["sha256"] = sha(self.source)
        for role in self.roles:
            wav = self.stems / f"{role}.wav"
            wavfile.write(wav, 44100, -self.samples * .5)
            self.manifest["stems"][role]["sha256"] = sha(wav)
        result = self.run_cli()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("registered combined vocals changed", result.stderr)
        self.assertFalse(self.out.exists())

    def test_late_component_mutation_before_publication_leaves_no_copy(self):
        import chordpilot_vocal_pair
        (self.stems / "manifest.json").write_text(json.dumps(self.manifest))
        original = self.session.read_bytes()
        def change_after_serialization():
            if (self.out / ".session-incomplete").exists():
                role = self.out / "stems/vocals_lead.wav"
                data = bytearray(role.read_bytes())
                data[-1] ^= 1
                role.write_bytes(data)
        with self.assertRaisesRegex(ValueError, "Prepared.*changed"):
            chordpilot_vocal_pair.import_pair(self.session, self.stems.parent, self.out, cancel_check=change_after_serialization)
        self.assertFalse(self.out.exists())
        self.assertEqual(self.session.read_bytes(), original)

    def test_refuses_incomplete_pair(self):
        (self.stems / "vocals_backing.wav").unlink()
        result = self.run_cli()
        self.assertIn("complete prepared pair", result.stderr)
        self.assertFalse(self.out.exists())

    def test_generation_rejects_invalid_local_weights_and_never_creates_session(self):
        # This uses the product entry point and never substitutes a missing download.
        cli = CLI.parents[2] / "backend/chordpilot.py"
        local = self.root / "missing-model.onnx"
        result = subprocess.run([sys.executable, str(cli), "generate-vocal-pair", str(self.session),
                                 str(local), str(self.out)],capture_output=True,text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Expected existing local Karaoke 2 ONNX weights",result.stdout)
        self.assertFalse(self.out.exists())

    def test_generation_and_registration_leave_no_partial_copy_when_session_changes(self):
        from unittest.mock import patch
        import chordpilot_vocal_pair
        import chordpilot_generate_vocal_pair

        before = self.session.read_bytes()
        def modify_after_inference(source, model, output, **kwargs):
            self.session.write_bytes(before + b" ")
        with patch.object(chordpilot_generate_vocal_pair, "prepare_pair", side_effect=modify_after_inference):
            with self.assertRaisesRegex(ValueError, "session changed"):
                chordpilot_vocal_pair.generate_pair_for_session(self.session, self.root / "model.onnx", self.out)
        self.assertFalse(self.out.exists())

    def test_generation_copies_both_roles_and_cleans_temporary_generation(self):
        from unittest.mock import patch
        import chordpilot_generate_vocal_pair
        import chordpilot_vocal_pair

        temp_outputs = []
        original = self.session.read_bytes()
        prepare = chordpilot_generate_vocal_pair.prepare_pair
        def estimate(combined, weights, target, **kwargs):
            temp_outputs.append(target)
            self.assertEqual(combined, self.source)
            return prepare(combined, weights, target, **kwargs)
        with patch.object(chordpilot_generate_vocal_pair, "separate_backing",
                          side_effect=lambda x, _, **kw: (x * .25, "fixture")), \
             patch.object(chordpilot_generate_vocal_pair, "prepare_pair", side_effect=estimate):
            saved = chordpilot_vocal_pair.generate_pair_for_session(self.session, self.root / "local.onnx", self.out)
        self.assertEqual(saved.parent, self.out)
        self.assertEqual(self.session.read_bytes(), original)
        self.assertEqual(len(temp_outputs), 1)
        self.assertFalse(temp_outputs[0].parent.exists())
        roles = json.loads(saved.read_text())["chart"]["stems"]["extra_stems"][-2:]
        self.assertEqual([r["name"] for r in roles], list(self.roles))
        self.assertTrue(all(Path(r["path"]).is_file() for r in roles))

    def test_confirmed_cancellation_returns_normally_and_never_creates_a_copy(self):
        cli = CLI.parents[2] / "backend/chordpilot.py"
        token = self.root / "cancel-me"
        token.touch()
        before = self.session.read_bytes()
        result = subprocess.run([sys.executable, str(cli), "generate-vocal-pair", str(self.session),
                                 str(self.root / "model.onnx"), str(self.out), "--cancel-file", str(token)],
                                capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {"ok": True, "cancelled": True})
        self.assertFalse(self.out.exists())
        self.assertEqual(self.session.read_bytes(), before)

    def test_generation_cancellation_after_stems_are_staged_leaves_no_committed_session(self):
        from unittest.mock import patch
        import chordpilot_vocal_pair
        import chordpilot_generate_vocal_pair

        token = self.root / "cancel-me"
        before = self.session.read_bytes()
        source = self.source.read_bytes()
        prepared = []
        actual_prepare = chordpilot_generate_vocal_pair.prepare_pair
        def remember(combined, weights, target, **kwargs):
            prepared.append(target)
            return actual_prepare(combined, weights, target, **kwargs)
        actual_rename = Path.rename
        def cancel_on_publish(path, target):
            # Set the signal during the copy, after both stems have landed
            # but before the final session rename is committed.
            rc = actual_rename(path, target)
            if Path(target) == self.out / "stems":
                token.touch()
            return rc
        with patch.object(chordpilot_generate_vocal_pair, "prepare_pair", side_effect=remember), \
             patch.object(chordpilot_generate_vocal_pair, "separate_backing", side_effect=lambda x, *_, **kw: (x * .25, "fixture")), \
             patch.object(Path, "rename", cancel_on_publish):
            with self.assertRaisesRegex(chordpilot_vocal_pair.VocalGenerationCancelled, "generation cancelled"):
                chordpilot_vocal_pair.generate_pair_for_session(self.session, self.root / "model.onnx", self.out, cancel_file=token)
        self.assertTrue(token.exists(), "expected cancellation during commit staging")
        self.assertFalse(self.out.exists())
        self.assertEqual(self.session.read_bytes(), before)
        self.assertEqual(self.source.read_bytes(), source)
        self.assertEqual(len(prepared), 1)
        self.assertFalse(prepared[0].parent.exists())
