import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from xml.etree import ElementTree as ET

import numpy as np

from chordpilot_audio import load_audio, pcm_to_float
from chordpilot_common import normalize_analysis_options
from chordpilot_export import render_musicxml, render_txt, write_csv
from chordpilot_lyrics import apply_lyrics_to_bars, bar_index_at_time
from chordpilot_midi import render_midi
from chordpilot_stems import _split_configured_command, demucs_env, run_demucs
from chordpilot_structure import analyze_structure_audio, project_sections
from chordpilot_vocal_pair import import_pair, vocal_context


class DeepWindowsBackendHardeningTests(unittest.TestCase):
    def test_pcm_to_float_centers_unsigned_8bit_and_load_audio_sanitizes_nonfinite_float32(self):
        silent_u8 = np.full(100, 128, dtype=np.uint8)
        centered = pcm_to_float(silent_u8, np)
        self.assertTrue(np.allclose(centered, 0.0))

        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "nonfinite.wav"
            from scipy.io import wavfile
            bad = np.array([0.0, np.nan, np.inf, -np.inf, 0.5], dtype=np.float32)
            wavfile.write(str(wav_path), 22050, bad)
            audio, sr = load_audio(wav_path, target_sr=22050)
            self.assertEqual(sr, 22050)
            self.assertTrue(np.isfinite(audio).all())

    def test_demucs_model_path_traversal_rejected_and_env_sets_utf8(self):
        opts = normalize_analysis_options({"demucs_model": "../../outside", "rhythm_engine": []})
        self.assertEqual(opts["demucs_model"], "htdemucs_6s")
        self.assertEqual(opts["rhythm_engine"], "onset")
        self.assertEqual(normalize_analysis_options([1, 2, 3])["demucs_model"], "htdemucs_6s")
        with self.assertRaisesRegex(ValueError, "Unsupported Demucs model"):
            run_demucs(Path("dummy.wav"), {"demucs_model": "../../outside"})
        env = demucs_env()
        self.assertEqual(env.get("PYTHONUTF8"), "1")

    def test_split_configured_command_preserves_quoted_windows_paths(self):
        with patch.object(os, "name", "nt"):
            tokens = _split_configured_command('"C:\\Program Files\\Python312\\python.exe" -m demucs')
        self.assertEqual(tokens, ["C:\\Program Files\\Python312\\python.exe", "-m", "demucs"])

    def test_huge_finite_floats_and_malformed_json_do_not_crash_exports_or_structure(self):
        chart = {
            "title": None,
            "tempo": 120,
            "duration": 4.0,
            "time_signature": "4/4",
            "bars": [
                {"number": None, "start": 0.0, "chord": 123},
                "not-a-dict",
                {"number": [2], "start": None, "chord": "G"},
            ],
            "structure": {
                "version": 1,
                "analysis": {"status": "estimated", "segments": [{"id": "s1", "start": 0.0, "end": 4.0, "group": "A"}]},
            },
        }
        project_sections(chart)
        self.assertIsInstance(render_txt(chart), str)
        ET.fromstring(render_musicxml(chart))
        with tempfile.TemporaryDirectory() as tmp:
            write_csv(chart, Path(tmp) / "out.csv")

        huge_midi_chart = {
            "tempo": 120,
            "time_signature": "4/4",
            "bars": [{"start": 0.0, "bass_events": [{"start": 0.0, "end": 1e308, "midi": 40}]}],
        }
        with self.assertRaisesRegex(ValueError, "exceeds the file format limit"):
            render_midi(huge_midi_chart)

        res = analyze_structure_audio(np.zeros(22050, dtype=np.float32), 22050, {"duration": 1.0, "bars": None})
        self.assertEqual(res["version"], 1)

        bars = [{"start": None}]
        apply_lyrics_to_bars(bars, None, 2.0)
        self.assertEqual(bar_index_at_time(bars, 2.0, 2.0), 0)

    def test_vocal_pair_rejects_null_fields_and_list_stems_manifest(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            sess = root / "s.json"
            wav = root / "vocals.wav"
            wav.write_bytes(b"RIFF0000WAVE")
            sess.write_text(json.dumps({
                "chart": {
                    "stems": {
                        "ok": True,
                        "stems": [{"name": "vocals", "path": str(wav)}],
                        "extra_stems": None,
                        "manifest": None,
                    }
                }
            }), encoding="utf8")
            _, _, _, src, extras = vocal_context(sess)
            self.assertEqual(src, wav)
            self.assertEqual(extras, [])

            pair = root / "pair"
            (pair / "stems").mkdir(parents=True)
            for name in ("vocals_lead.wav", "vocals_backing.wav"):
                (pair / "stems" / name).write_bytes(b"RIFF")
            (pair / "stems" / "manifest.json").write_text(json.dumps({
                "schema": True,
                "estimate": True,
                "source_role": "vocals",
                "stems": ["vocals_lead", "vocals_backing"],
                "source": {},
            }), encoding="utf8")
            with self.assertRaisesRegex(ValueError, "version 1 prepared vocal pair"):
                import_pair(sess, pair, root / "out")


if __name__ == "__main__":
    unittest.main()
