import json
import os
import struct
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

BACKEND = Path(__file__).resolve().parents[2] / "backend"
sys.path.insert(0, str(BACKEND))

import chordpilot_audio as audio
import chordpilot_cache as cache
import chordpilot_stems as stems


class CacheTests(unittest.TestCase):
    def test_long_algorithm_revisions_round_trip_without_windows_path_overflow(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);(root/'analysis').mkdir();source=root/'song.wav';source.write_bytes(b'audio')
            with patch.object(cache,'cache_root',return_value=root):
                mode='fast-'+('algorithm-revision-'*20)
                cache.write_analysis_cache(source,{'title':'Song','analysis_engine':{}},mode)
                self.assertEqual(cache.read_analysis_cache(source,mode)['title'],'Song')
                self.assertNotEqual(cache.analysis_cache_path(source,mode),cache.analysis_cache_path(source,mode+'next'))

    def test_cache_root_uses_configured_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            configured = Path(directory) / "persistent-cache"
            with patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": str(configured)}):
                self.assertEqual(cache.cache_root(), configured)
                self.assertTrue(configured.is_dir())

    def test_cache_root_creates_child_directories(self):
        with tempfile.TemporaryDirectory() as directory:
            configured = Path(directory) / "persistent-cache"
            with patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": str(configured)}):
                cache.cache_root()
            for child in ("decoded", "analysis", "stems", "history"):
                self.assertTrue((configured / child).is_dir())

    def test_cache_root_keeps_temp_default_without_environment(self):
        with patch.dict(os.environ, {}, clear=True):
            root = cache.cache_root()
        self.assertEqual(root, Path(tempfile.gettempdir()) / "ChordPilot")

    def test_fingerprint_and_key_change_with_file(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "song.bin"
            path.write_bytes(b"one")
            fingerprint = cache.file_fingerprint(path)
            first = cache.cache_key(path)
            self.assertEqual(fingerprint["size"], 3)
            self.assertEqual(fingerprint["path"], str(path.resolve()))
            path.write_bytes(b"different")
            self.assertNotEqual(first, cache.cache_key(path))

    def test_analysis_cache_round_trip_and_invalid_json(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "analysis").mkdir()
            source = root / "song.wav"
            source.write_bytes(b"audio")
            with patch.object(cache, "cache_root", return_value=root):
                self.assertIsNone(cache.read_analysis_cache(source, "fast"))
                payload = {"title": "Song", "analysis_engine": {"cache": "none"}}
                cache.write_analysis_cache(source, payload, "fast")
                loaded = cache.read_analysis_cache(source, "fast")
                self.assertEqual(loaded["title"], "Song")
                self.assertEqual(loaded["analysis_engine"]["cache"], "analysis cache hit")
                cache.analysis_cache_path(source, "fast").write_text("not json", encoding="utf8")
                self.assertIsNone(cache.read_analysis_cache(source, "fast"))

    def test_append_history_writes_summary_only(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "history").mkdir()
            payload = {"title": "Song", "source_path": "x", "duration": 1, "tempo": 120, "key": "C", "bars": [{}, {}], "analysis_engine": {"mode": "fast"}}
            with patch.object(cache, "cache_root", return_value=root):
                cache.append_history(payload)
            row = json.loads((root / "history" / "analysis-history.jsonl").read_text(encoding="utf8"))
            self.assertEqual(row["bars"], 2)
            self.assertNotIn("bars_payload", row)


class AudioTests(unittest.TestCase):
    def test_audio_duration_reads_wave_header_and_falls_back(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "tone.wav"
            with wave.open(str(path), "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(8000)
                handle.writeframes(struct.pack("<" + "h" * 8000, *([0] * 8000)))
            with patch.object(audio, "load_audio", side_effect=RuntimeError("no scipy")):
                self.assertEqual(audio.audio_duration(path), 1.0)
                self.assertEqual(audio.audio_duration(Path(directory) / "missing.mp3"), 180.0)

    def test_resolve_ffmpeg_prefers_valid_configuration(self):
        with tempfile.TemporaryDirectory() as directory:
            executable = Path(directory) / "ffmpeg"
            executable.write_text("", encoding="utf8")
            with patch.dict(os.environ, {"CHORDPILOT_FFMPEG": str(executable)}):
                self.assertEqual(audio.resolve_ffmpeg(), str(executable))

    def test_waveform_peaks_normalizes_bins(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest("numpy is not installed")
        values = np.asarray([0.0, -0.5, 1.0, -0.25], dtype=np.float32)
        with patch.object(audio, "load_audio", return_value=(values, 4)):
            self.assertEqual(audio.waveform_peaks(Path("x.wav"), bins=2), [0.5, 1.0])
        with patch.object(audio, "load_audio", return_value=(np.asarray([], dtype=np.float32), 4)):
            self.assertEqual(audio.waveform_peaks(Path("x.wav")), [])

    def test_waveform_detail_preserves_short_transients_in_long_audio(self):
        import numpy as np
        values = np.zeros(1000 * 120, dtype=np.float32)
        values[60000] = 1
        values[60100] = .5
        with patch.object(audio, "load_audio", return_value=(values, 1000)):
            peaks = audio.waveform_peaks(Path("x.wav"))
        self.assertEqual(len(peaks), 12000)
        self.assertEqual(peaks[6000], 1)
        self.assertEqual(peaks[6010], .5)
        self.assertEqual(peaks[6005], 0)

    def test_pcm_conversion_handles_integer_and_float(self):
        try:
            import numpy as np
        except ImportError:
            self.skipTest("numpy is not installed")
        integer = audio.pcm_to_float(np.asarray([-32768, 0, 32767], dtype=np.int16), np)
        self.assertAlmostEqual(float(integer[0]), -1.0)
        self.assertAlmostEqual(float(integer[-1]), 32767 / 32768)
        floating = audio.pcm_to_float(np.asarray([0.25], dtype=np.float64), np)
        self.assertEqual(str(floating.dtype), "float32")


class StemTests(unittest.TestCase):
    def test_find_existing_stems_requires_known_names(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            nested = root / "model" / "song"
            nested.mkdir(parents=True)
            for name in ("vocals", "drums", "bass"):
                (nested / f"{name}.wav").write_bytes(b"")
            (nested / "piano.wav").write_bytes(b"")
            found = stems.find_existing_stems(root)
            self.assertEqual(set(found), {"vocals", "drums", "bass"})

    def test_error_summary_prefers_tail_and_handles_empty(self):
        self.assertEqual(stems.demucs_error_summary("", ""), "no error output")
        lines = stems.demucs_error_summary("out", "\n".join(f"err{i}" for i in range(10)))
        self.assertNotIn("err0", lines)
        self.assertIn("err9", lines)
        self.assertTrue(lines.endswith("out"))

    def test_configured_demucs_command_path_or_words(self):
        with tempfile.TemporaryDirectory() as directory:
            executable = Path(directory) / "demucs.exe"
            executable.write_text("", encoding="utf8")
            with patch.dict(os.environ, {"CHORDPILOT_DEMUCS": str(executable)}):
                self.assertEqual(stems.resolve_demucs_command(), [str(executable)])
            with patch.dict(os.environ, {"CHORDPILOT_DEMUCS": "python -m demucs"}):
                self.assertEqual(stems.resolve_demucs_command(), ["python", "-m", "demucs"])

    def test_auto_install_can_be_disabled(self):
        with patch.dict(os.environ, {"CHORDPILOT_AUTO_INSTALL_DEMUCS": "false"}):
            self.assertIsNone(stems.install_demucs_for_user())

    def test_find_existing_stems_include_aux_returns_six_stem_instruments(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            nested = root / "htdemucs_6s" / "song"
            nested.mkdir(parents=True)
            for name in ("vocals", "drums", "bass", "other", "piano", "guitar"):
                (nested / f"{name}.wav").write_bytes(b"")
            self.assertEqual(set(stems.find_existing_stems(root)), {"vocals", "drums", "bass", "other"})
            self.assertEqual(set(stems.find_existing_stems(root, include_aux=True)),
                             {"vocals", "drums", "bass", "other", "piano", "guitar"})

    def test_run_demucs_internal_retries_on_cpu_after_cuda_oom(self):
        import numpy as np
        import types
        devices_tried = []

        class FakeTensor:
            def __init__(self, arr):
                self.arr = arr
            def mean(self, *args, **kwargs):
                return self
            def std(self):
                return FakeScalar(1.0)
            def unsqueeze(self, dim):
                return self
            def detach(self):
                return self
            def cpu(self):
                return self
            def numpy(self):
                return self.arr
            def __sub__(self, other):
                return self
            def __truediv__(self, other):
                return self
            def __mul__(self, other):
                return self
            def __add__(self, other):
                return self
            def __getitem__(self, idx):
                return self

        class FakeScalar(float):
            pass

        class FakeModel:
            samplerate = 44100
            sources = ["vocals", "drums", "bass", "other"]
            def eval(self):
                return self
            def to(self, dev):
                return self

        def fake_apply_model(model, mix, **kwargs):
            dev = kwargs.get("device")
            devices_tried.append(dev)
            if dev == "cuda":
                raise RuntimeError("CUDA out of memory")
            return FakeTensor(np.zeros((2, 8), dtype=np.float32))

        fake_torch = types.SimpleNamespace(
            from_numpy=lambda arr: FakeTensor(arr),
            tensor=lambda v: FakeScalar(v),
            no_grad=lambda: __import__("contextlib").nullcontext(),
            cuda=types.SimpleNamespace(is_available=lambda: False, empty_cache=lambda: None),
        )
        fake_demucs_apply = types.SimpleNamespace(apply_model=fake_apply_model)
        fake_demucs_pretrained = types.SimpleNamespace(get_model=lambda name: FakeModel())
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            song = root / "song.wav"
            song.write_bytes(b"")
            with patch.dict(sys.modules, {
                "torch": fake_torch,
                "demucs.apply": fake_demucs_apply,
                "demucs.pretrained": fake_demucs_pretrained,
            }), patch.object(stems, "resolve_demucs_device", return_value="cuda"), \
                 patch.object(stems, "load_demucs_mix", return_value=np.zeros((2, 8), dtype=np.float32)), \
                 patch.object(stems, "stem_info", side_effect=lambda name, p: {"name": name, "path": str(p)}):
                res = stems.run_demucs_internal(song, root / "stems", "htdemucs")
        self.assertEqual(devices_tried, ["cuda", "cpu"])
        self.assertTrue(res["ok"])

    def test_roformer_cascade_and_dereverb_use_distinct_cache_and_preserve_stems(self):
        import numpy as np
        from scipy.io import wavfile
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            song = root / "song.wav"
            song.write_bytes(b"orig")
            rf_voc = root / "rf_vocals.wav"
            rf_voc.write_bytes(b"roformer-vocals")
            rf_inst = root / "rf_inst.wav"
            rf_inst.write_bytes(b"roformer-inst")
            dry_oth = root / "other.dry.wav"
            dry_oth.write_bytes(b"dry-other")

            def fake_internal(demucs_in, stems_dir, model_name="htdemucs_6s", stem_folder_name=None):
                out = stems_dir / model_name / (stem_folder_name or "song")
                out.mkdir(parents=True, exist_ok=True)
                samples = np.zeros((16, 2), dtype=np.int16)
                for n in ("vocals", "drums", "bass", "other", "piano"):
                    wavfile.write(str(out / f"{n}.wav"), 8000, samples)
                return {"ok": True}

            with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "separate_with_audio_separator", return_value=[rf_voc, rf_inst]) as sep_mock, \
                 patch.object(stems, "run_demucs_internal", side_effect=fake_internal) as dem_mock, \
                 patch.object(stems, "dereverb_audio", return_value=dry_oth) as dry_mock, \
                 patch.object(stems, "stem_info", side_effect=lambda name, p: {"name": name, "path": str(p)}):
                res = stems.run_demucs(song, {"demucs_model": "htdemucs_6s", "vocal_separator": "roformer", "dereverb": True})

            self.assertTrue(res["ok"])
            self.assertTrue(res["directory"].endswith("htdemucs_6s-roformer-dry"))
            self.assertEqual([s["name"] for s in res["extra_stems"]], ["piano", "other_residual"])
            sep_mock.assert_called_once()
            dem_mock.assert_called_once()
            self.assertEqual(dem_mock.call_args.args[0], rf_inst)
            self.assertGreaterEqual(dry_mock.call_count, 2)
            voc_out = Path(next(s["path"] for s in res["stems"] if s["name"] == "vocals"))
            oth_out = Path(next(s["path"] for s in res["stems"] if s["name"] == "other"))
            self.assertEqual(voc_out.read_bytes(), b"roformer-vocals")
            self.assertEqual(oth_out.read_bytes(), b"dry-other")

    def test_merge_six_stem_accompaniment_preserves_isolated_stems_and_completes_other(self):
        import numpy as np
        from scipy.io import wavfile
        with tempfile.TemporaryDirectory() as directory:
            out = Path(directory)
            sr = 8000
            for name, amp in (("other", 0.1), ("guitar", 0.3), ("piano", 0.2)):
                samples = (np.full((400, 2), amp, dtype=np.float32) * 32767.0).astype(np.int16)
                wavfile.write(str(out / f"{name}.wav"), sr, samples)
            written = {k: out / f"{k}.wav" for k in ("other", "guitar", "piano")}
            stems._merge_six_stem_accompaniment(written)
            self.assertTrue((out / "other_residual.wav").is_file())
            _, merged = wavfile.read(str(out / "other.wav"))
            _, gtr = wavfile.read(str(out / "guitar.wav"))
            self.assertAlmostEqual(float(merged[0, 0]) / 32767.0, 0.6, places=2)
            self.assertAlmostEqual(float(gtr[0, 0]) / 32767.0, 0.3, places=2)
            found = {**written, **{name: out / f"{name}.wav" for name in ("vocals", "bass", "drums")}}
            with patch.object(stems, "stem_info", side_effect=lambda name, path: {"name": name, "path": str(path)}):
                result = stems._build_stems_payload("demucs cached", out, found)
            residual = next(s for s in result["extra_stems"] if s["name"] == "other_residual")
            _, remaining = wavfile.read(residual["path"])
            self.assertAlmostEqual(float(remaining[0, 0]) / 32767.0, 0.1, places=2)

    def test_failed_dereverb_is_retried_instead_of_caching_unprocessed_stems(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            dry_path = root / "dry.wav"
            dry_path.write_bytes(b"dry")

            def separate(_source, output, _model, **_kwargs):
                output.mkdir(parents=True, exist_ok=True)
                for name in stems.STEM_NAMES:
                    (output / f"{name}.wav").write_bytes(b"unprocessed")

            with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "run_demucs_internal", side_effect=separate), \
                 patch.object(stems, "dereverb_audio", side_effect=[RuntimeError("model failed"), dry_path]) as dereverb, \
                 patch.object(stems, "stem_info", side_effect=lambda name, path: {"name": name, "path": str(path)}):
                options = {"dereverb": True, "vocal_separator": "demucs"}
                with self.assertRaisesRegex(RuntimeError, "model failed"):
                    stems.run_demucs(root / "song.wav", options)
                retried = stems.run_demucs(root / "song.wav", options)
                cached = stems.run_demucs(root / "song.wav", options)
            for result in (retried, cached):
                other = next(s for s in result["stems"] if s["name"] == "other")
                self.assertEqual(Path(other["path"]).read_bytes(), b"dry")
            self.assertEqual(dereverb.call_count, 2)

    def test_auto_vocal_separator_picks_roformer_when_available_else_demucs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            song = root / "song.wav"
            song.write_bytes(b"audio")
            rf_voc = root / "rf_vocals.wav"
            rf_voc.write_bytes(b"v")
            rf_inst = root / "rf_inst.wav"
            rf_inst.write_bytes(b"i")

            def fake_internal(demucs_in, stems_dir, model_name="htdemucs_6s", stem_folder_name=None):
                out = stems_dir / model_name / (stem_folder_name or "song")
                out.mkdir(parents=True, exist_ok=True)
                for n in ("vocals", "drums", "bass", "other"):
                    (out / f"{n}.wav").write_bytes(b"d")
                return {"ok": True}

            with patch.object(stems, "stems_cache_dir", return_value=root / "cache1"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "resolve_audio_separator_command", return_value=["audio-separator"]), \
                 patch.object(stems, "separate_with_audio_separator", return_value=[rf_voc, rf_inst]) as sep_mock, \
                 patch.object(stems, "run_demucs_internal", side_effect=fake_internal), \
                 patch.object(stems, "stem_info", side_effect=lambda name, p: {"name": name, "path": str(p)}):
                res_auto = stems.run_demucs(song)
            sep_mock.assert_called_once()
            self.assertIn("roformer", res_auto["engine"])

            with patch.object(stems, "stems_cache_dir", return_value=root / "cache2"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "resolve_audio_separator_command", return_value=None), \
                 patch.object(stems, "separate_with_audio_separator") as sep_none_mock, \
                 patch.object(stems, "run_demucs_internal", side_effect=fake_internal), \
                 patch.object(stems, "stem_info", side_effect=lambda name, p: {"name": name, "path": str(p)}):
                res_fallback = stems.run_demucs(song)
            sep_none_mock.assert_not_called()
            self.assertEqual(res_fallback["engine"], "demucs htdemucs_6s internal")

    def test_demucs_env_strips_pythonhome_and_pythonpath(self):
        with patch.dict(os.environ, {"PYTHONHOME": "C:\\QGIS\\Python312", "PYTHONPATH": "C:\\QGIS\\lib"}, clear=False), \
             patch.object(stems, "resolve_ffmpeg", return_value=None):
            env = stems.demucs_env()
        self.assertNotIn("PYTHONHOME", env)
        self.assertNotIn("PYTHONPATH", env)


if __name__ == "__main__":
    unittest.main()
