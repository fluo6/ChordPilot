import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
import chordpilot_stems as stems


class ProcessedStemModelCacheTests(unittest.TestCase):
    def test_model_selection_rebuilds_only_when_effective_models_change(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            song = root / "song.wav"
            calls = []

            def separate(source, output_dir, model_filename):
                calls.append(model_filename)
                output_dir.mkdir(parents=True, exist_ok=True)
                if source == song:
                    result = [output_dir / "vocals.wav", output_dir / "instrumental.wav"]
                else:
                    result = [output_dir / "dry.wav"]
                for file in result:
                    file.write_text(model_filename)
                return result

            def fake_demucs(source, folder, model, **kwargs):
                assert source.is_file()
                out = folder / "generated"
                out.mkdir(parents=True)
                for name in stems.STEM_NAMES:
                    (out / f"{name}.wav").write_text("raw " + name)

            def run(voice, dry):
                with patch.dict(os.environ, {"CHORDPILOT_DEREVERB_MODEL": dry}, clear=False):
                    return stems.run_demucs(song, {
                        "vocal_separator": "roformer", "roformer_model": voice, "dereverb": True,
                    })

            def take(result, name):
                return Path(next(s["path"] for s in result["stems"] if s["name"] == name)).read_text()

            with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "separate_with_audio_separator", side_effect=separate), \
                 patch.object(stems, "run_demucs_internal", side_effect=fake_demucs), \
                 patch.object(stems, "stem_info", side_effect=lambda name, path: {"name": name, "path": str(path), "content_sha256": stems.file_fingerprint(path)["sha256"]}):
                first = run("voice-A.ckpt", "dry-A.ckpt")
                voice_changed = run("voice-B.ckpt", "dry-A.ckpt")
                dry_changed = run("voice-B.ckpt", "dry-B.ckpt")
                first_again = run(" voice-A.ckpt ", " dry-A.ckpt ")
                # Reproduce Codex's processed-cache repair on a disposable copy.
                (Path(first["directory"]) / "bass.wav").unlink()
                recovered = run("voice-A.ckpt", "dry-A.ckpt")
                warm = run("voice-A.ckpt", "dry-A.ckpt")
                second_again = run("voice-B.ckpt", "dry-B.ckpt")

            self.assertEqual(take(first, "vocals"), "voice-A.ckpt")
            self.assertEqual(take(voice_changed, "vocals"), "voice-B.ckpt")
            self.assertEqual(take(dry_changed, "other"), "dry-B.ckpt")
            self.assertEqual(first_again["engine"], "demucs cached")
            self.assertEqual(first_again["stems"], first["stems"])
            self.assertEqual(len({r["directory"] for r in (first, voice_changed, dry_changed)}), 3)
            self.assertEqual(calls, ["voice-A.ckpt", "dry-A.ckpt", "voice-B.ckpt", "dry-A.ckpt",
                                     "voice-B.ckpt", "dry-B.ckpt", "voice-A.ckpt", "dry-A.ckpt"])
            self.assertNotEqual(recovered["directory"], first["directory"])
            self.assertEqual(take(recovered, "bass"), "raw bass")
            self.assertEqual(take(recovered, "vocals"), "voice-A.ckpt")
            self.assertEqual(take(recovered, "other"), "dry-A.ckpt")
            self.assertEqual(warm["engine"], "demucs cached")
            self.assertEqual(warm["stems"], recovered["stems"])
            self.assertEqual(second_again["stems"], dry_changed["stems"])

    def test_previous_processed_cache_without_model_provenance_is_not_trusted(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            legacy = root / "cache" / "processed-v1" / "bundles-v2" / "htdemucs_6s-roformer"
            legacy.mkdir(parents=True)
            for name in stems.STEM_NAMES:
                (legacy / f"{name}.wav").write_text("different-model")

            with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                 patch.object(stems, "ensure_demucs_available", side_effect=RuntimeError("fresh request")), \
                 patch.object(stems, "stem_info", side_effect=lambda name, path: {"name": name, "path": str(path), "content_sha256": stems.file_fingerprint(path)["sha256"]}):
                with self.assertRaisesRegex(RuntimeError, "fresh request"):
                    stems.run_demucs(root / "song.wav", {"vocal_separator": "roformer"})
            self.assertEqual((legacy / "vocals.wav").read_text(), "different-model")


if __name__ == "__main__":
    unittest.main()
