import sys
import tempfile
import types
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

BACKEND = Path(__file__).resolve().parents[2] / "backend"
sys.path.insert(0, str(BACKEND))

import chordpilot_lyrics as lyrics_mod
from chordpilot_lyrics import (
    apply_lyrics_to_bars, bar_index_at_time, clamp_time, clean_lyric_text,
    lyric_confidence, lyrics_unavailable, select_lyrics_source,
)


class LyricsTests(unittest.TestCase):
    def test_clean_text_collapses_whitespace(self):
        self.assertEqual(clean_lyric_text("  hello\n  world\t "), "hello world")
        self.assertEqual(clean_lyric_text(None), "")

    def test_clamp_time_handles_invalid_and_bounds(self):
        self.assertEqual(clamp_time("1.23456", 10), 1.235)
        self.assertEqual(clamp_time(-2, 10), 0.0)
        self.assertEqual(clamp_time(20, 10), 10)
        self.assertEqual(clamp_time("bad", 10), 0.0)
        self.assertEqual(clamp_time(2, -1), 0.0)

    def test_lyric_confidence_clamps_and_uses_fallbacks(self):
        self.assertEqual(lyric_confidence(0, 0), 0.98)
        self.assertEqual(lyric_confidence(1, -1.2), 0.0)
        self.assertEqual(lyric_confidence("bad", "bad"), 0.55)
        self.assertGreater(lyric_confidence(0.1, -0.2), 0.8)

    def test_bar_index_at_time_handles_boundaries_and_tail(self):
        bars = [{"start": 0}, {"start": 2}, {"start": 4}]
        self.assertEqual(bar_index_at_time(bars, 0, 6), 0)
        self.assertEqual(bar_index_at_time(bars, 1.999, 6), 0)
        self.assertEqual(bar_index_at_time(bars, 2, 6), 1)
        self.assertEqual(bar_index_at_time(bars, 6, 6), 2)
        self.assertIsNone(bar_index_at_time([], 1, 6))

    def test_apply_lyrics_excludes_empty_interval_at_source_endpoint(self):
        bars = [{"start": 0}, {"start": 2}]
        apply_lyrics_to_bars(bars, [
            {"start": 3.9, "end": 4, "text": "opaque in-range"},
            {"start": 4, "end": 4, "text": "opaque endpoint"},
        ], 4)
        self.assertEqual(bars[1]["lyrics"], "opaque in-range")

    def test_apply_lyrics_groups_by_midpoint_and_preserves_existing_empty_policy(self):
        bars = [{"start": 0}, {"start": 2, "lyrics": "manual"}, {"start": 4}]
        lines = [
            {"start": 0.2, "end": 0.8, "text": " first "},
            {"start": 0.9, "end": 1.3, "text": "second"},
            {"start": 2.2, "end": 2.8, "text": "replacement"},
            {"start": 4.1, "end": 4.2, "text": "   "},
        ]
        apply_lyrics_to_bars(bars, lines, 6)
        self.assertEqual(bars[0]["lyrics"], "first / second")
        self.assertEqual(bars[0]["lyrics_source"], "auto")
        self.assertEqual(bars[1]["lyrics"], "replacement")
        self.assertEqual(bars[2]["lyrics"], "")

    def test_lyrics_before_chart_and_after_duration_never_attach_to_last_bar(self):
        bars = [{"start": 1}, {"start": 2}, {"start": 3}]
        lines = [
            {"start": .1, "end": .3, "text": "before chart"},
            {"start": 1.98, "end": 2., "text": "first"},
            {"start": 2., "end": 2., "text": "second"},
            {"start": 2.3, "end": 2.5, "text": "two  words"},
            {"start": 5., "end": 5.1, "text": "past chart"},
            {"start": None, "end": 1., "text": "invalid"},
            {"start": 2.8, "end": 2.3, "text": "reversed"},
        ]
        apply_lyrics_to_bars(bars, lines, 4.)
        self.assertEqual([b.get("lyrics") for b in bars], ["first", "second / two words", ""])
        self.assertIsNone(bar_index_at_time(bars, .99, 4.))
        self.assertIsNone(bar_index_at_time(bars, 4.01, 4.))

    def test_source_selection_prefers_vocals_and_can_force_full_mix(self):
        source = Path("song.wav")
        stems = {"stems": [{"name": "vocals", "path": "vocals.wav"}, {"name": "bass", "path": "bass.wav"}]}
        self.assertEqual(select_lyrics_source(source, stems, {"lyrics_source": "auto"}), (Path("vocals.wav"), "vocals stem"))
        self.assertEqual(select_lyrics_source(source, stems, {"lyrics_source": "vocals"}), (Path("vocals.wav"), "vocals stem"))
        self.assertEqual(select_lyrics_source(source, stems, {"lyrics_source": "full_mix"}), (source, "full mix"))

    def test_optional_generated_vocal_receipt_cannot_bind_replaced_bytes(self):
        import hashlib,os
        sha=lambda x:hashlib.sha256(x).hexdigest()
        for stage in ("before","during","stable"):
            with self.subTest(stage=stage),tempfile.TemporaryDirectory() as directory:
                source=Path(directory)/"master.wav";source.write_bytes(b"master")
                vocal=Path(directory)/"vocal.wav";vocal.write_bytes(b"voice-A")
                row={"name":"vocals","path":str(vocal),"content_sha256":sha(b"voice-A")}
                if stage=="before":vocal.write_bytes(b"voice-B")
                def transcribe(*args):
                    if stage=="during":
                        stat=vocal.stat();vocal.write_bytes(b"voice-B");os.utime(vocal,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                    return [{"start":0,"end":1,"text":"opaque fixture"}],"en"
                with patch("chordpilot_stems.run_demucs",return_value={"ok":True,"stems":[row]}), \
                     patch.object(lyrics_mod.importlib.util,"find_spec",return_value=True), \
                     patch.object(lyrics_mod,"transcribe_with_faster_whisper",side_effect=transcribe) as first, \
                     patch.object(lyrics_mod,"transcribe_with_openai_whisper") as second:
                    result=lyrics_mod.generate_lyrics_reference(source,None,{"lyrics_source":"vocals"},2.)
                    second.assert_not_called()
                self.assertEqual(result["ok"],stage=="stable")
                self.assertEqual(first.call_count,0 if stage=="before" else 1)
                if stage=="stable":self.assertEqual(result["source_content_sha256"],sha(b"voice-A"))
                else:self.assertEqual(result["lines"],[])

    def test_unavailable_payload_is_structured(self):
        result = lyrics_unavailable("not installed")
        self.assertEqual(result, {"ok": False, "engine": "lyrics unavailable", "error": "not installed", "lines": []})

    def test_faster_whisper_receives_decoded_16khz_array_avoiding_pyav(self):
        import numpy as np
        import scipy.io.wavfile  # noqa: F401 - prevent patch.dict(sys.modules) from evicting C extensions
        import scipy.signal  # noqa: F401
        received = {}

        class FakeModel:
            def __init__(self, *args, **kwargs):
                pass

            def transcribe(self, audio, **kwargs):
                if isinstance(audio, str):
                    raise TypeError("open() got an unexpected keyword argument 'metadata_errors'")
                received["audio"] = audio
                received["kwargs"] = kwargs
                seg = types.SimpleNamespace(start=0.25, end=1.1, text="  hello world  ", no_speech_prob=0.1, avg_logprob=-0.2)
                return [seg], types.SimpleNamespace(language="zh")

        with tempfile.TemporaryDirectory() as directory:
            wav_path = Path(directory) / "vocals.wav"
            with wave.open(str(wav_path), "wb") as handle:
                handle.setnchannels(2)
                handle.setsampwidth(2)
                handle.setframerate(44100)
                handle.writeframes(b"\x00\x00" * 4410 * 2)
            fake_mod = types.SimpleNamespace(WhisperModel=FakeModel)
            with patch.dict(sys.modules, {"faster_whisper": fake_mod}), \
                 patch.object(lyrics_mod, "resolve_lyrics_device", return_value="cpu"):
                lines, lang = lyrics_mod.transcribe_with_faster_whisper(wav_path, "small", 10.0, "zh")
        self.assertIsInstance(received["audio"], np.ndarray)
        self.assertEqual(received["audio"].dtype, np.float32)
        self.assertEqual(received["audio"].ndim, 1)
        self.assertEqual(len(received["audio"]), 1600)
        self.assertEqual(lang, "zh")
        self.assertEqual(len(lines), 1)
        self.assertEqual(lines[0]["text"], "hello world")

    def test_openai_whisper_receives_decoded_16khz_array_and_handles_empty(self):
        import numpy as np
        import scipy.io.wavfile  # noqa: F401
        import scipy.signal  # noqa: F401
        received = []

        class FakeWhisperModel:
            def transcribe(self, audio, **kwargs):
                if isinstance(audio, str):
                    raise RuntimeError("bare ffmpeg on PATH unavailable")
                received.append(audio)
                return {"language": "en", "segments": [{"start": 0.1, "end": 0.9, "text": " line one ", "no_speech_prob": 0.05, "avg_logprob": -0.1}]}

        fake_whisper = types.SimpleNamespace(load_model=lambda name, device="cpu": FakeWhisperModel())
        with tempfile.TemporaryDirectory() as directory:
            wav_path = Path(directory) / "vocals.wav"
            with wave.open(str(wav_path), "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(16000)
                handle.writeframes(b"\x00\x00" * 800)
            empty_path = Path(directory) / "empty.wav"
            with wave.open(str(empty_path), "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(16000)
                handle.writeframes(b"")
            with patch.dict(sys.modules, {"whisper": fake_whisper}), \
                 patch.object(lyrics_mod, "resolve_lyrics_device", return_value="cpu"):
                lines, lang = lyrics_mod.transcribe_with_openai_whisper(wav_path, "tiny", 5.0, "")
                empty_lines, empty_lang = lyrics_mod.transcribe_with_openai_whisper(empty_path, "tiny", 5.0, "en")
        self.assertEqual(len(received), 1)
        self.assertIsInstance(received[0], np.ndarray)
        self.assertEqual(received[0].dtype, np.float32)
        self.assertEqual(lang, "en")
        self.assertEqual(lines[0]["text"], "line one")
        self.assertEqual((empty_lines, empty_lang), ([], "en"))

    def test_both_lyric_engines_keep_intervals_inside_submillisecond_source_tail(self):
        duration=1.0034
        rows=[{"start":.3,"end":.31,"text":"fixture"},
              {"start":.98,"end":2.,"text":"fixture"},
              {"start":duration,"end":duration+.1,"text":"fixture"},
              {"start":1.2,"end":1.5,"text":"fixture"}]
        class FakeFast:
            def __init__(self,*args,**kwargs):pass
            def transcribe(self,*args,**kwargs):
                return [types.SimpleNamespace(**r) for r in rows],types.SimpleNamespace(language="en")
        class FakeOpen:
            def transcribe(self,*args,**kwargs):
                return {"segments":rows,"language":"en"}
        modules={"faster_whisper":types.SimpleNamespace(WhisperModel=FakeFast),
                 "whisper":types.SimpleNamespace(load_model=lambda *args,**kwargs:FakeOpen())}
        with patch.dict(sys.modules,modules),patch.object(lyrics_mod,"load_lyrics_audio",return_value=[0]),patch.object(lyrics_mod,"resolve_lyrics_device",return_value="cpu"):
            for transcribe in (lyrics_mod.transcribe_with_faster_whisper,lyrics_mod.transcribe_with_openai_whisper):
                with self.subTest(engine=transcribe.__name__):
                    result,_=transcribe(Path("opaque.wav"),"tiny",duration,"en")
                    self.assertEqual(len(result),2)
                    self.assertEqual([(r["start"],r["end"]) for r in result],[(.3,.35),(.98,duration)])
                    self.assertTrue(all(0<=r["start"]<r["end"]<=duration for r in result))

    def test_load_lyrics_audio_falls_back_to_path_string_if_decode_fails(self):
        import chordpilot_audio
        target = Path("missing.mp3")
        with patch.object(chordpilot_audio, "load_audio", side_effect=RuntimeError("no ffmpeg")):
            self.assertEqual(lyrics_mod.load_lyrics_audio(target), str(target))

    def test_faster_whisper_extracts_merged_word_timestamps(self):
        words = [
            types.SimpleNamespace(start=0.2, end=0.45, word=" Cal"),
            types.SimpleNamespace(start=0.45, end=0.7, word="ifornia"),
            types.SimpleNamespace(start=0.75, end=1.0, word=" baby,"),
        ]
        seg = types.SimpleNamespace(start=0.2, end=1.0, text="California baby", words=words, no_speech_prob=0.1, avg_logprob=-0.2)

        class FakeModel:
            def __init__(self, *args, **kwargs):
                pass
            def transcribe(self, audio, **kwargs):
                self.kwargs = kwargs
                return [seg], types.SimpleNamespace(language="en")

        fake = FakeModel()
        fake_mod = types.SimpleNamespace(WhisperModel=lambda *a, **k: fake)
        with patch.dict(sys.modules, {"faster_whisper": fake_mod}), \
             patch.object(lyrics_mod, "load_lyrics_audio", return_value=[0]), \
             patch.object(lyrics_mod, "resolve_lyrics_device", return_value="cpu"):
            lines, _lang = lyrics_mod.transcribe_with_faster_whisper(Path("v.wav"), "small", 5.0, "en")
        self.assertTrue(fake.kwargs["word_timestamps"])
        self.assertEqual(lines[0]["words"], [
            {"start": 0.2, "end": 0.7, "text": "California"},
            {"start": 0.75, "end": 1.0, "text": "baby"},
        ])

    def test_apply_lyrics_splits_word_timestamps_across_bars_and_snaps_phrase_pickup(self):
        bars = [{"start": 0.0}, {"start": 2.0}, {"start": 4.0}]
        lines = [{
            "start": 1.6,
            "end": 4.8,
            "text": "每次逗留时候",
            "words": [
                {"start": 1.65, "end": 1.95, "text": "每"},
                {"start": 2.1, "end": 2.5, "text": "次"},
                {"start": 3.2, "end": 3.6, "text": "逗"},
                {"start": 4.1, "end": 4.7, "text": "留时候"},
            ],
        }]
        apply_lyrics_to_bars(bars, lines, 6.0)
        self.assertEqual(bars[0]["lyrics"], "")
        self.assertEqual(bars[1]["lyrics"], "每次逗")
        self.assertEqual([ev["text"] for ev in bars[1]["lyric_events"]], ["每", "次", "逗"])
        self.assertEqual(bars[1]["lyric_events"][0]["start"], 2.0)
        self.assertEqual(bars[2]["lyrics"], "留时候")
        self.assertEqual([ev["text"] for ev in bars[2]["lyric_events"]], ["留时候"])


if __name__ == "__main__":
    unittest.main()

class LyricSourceIntervalTests(unittest.TestCase):
    def test_in_range_midpoint_does_not_authorize_out_of_source_interval(self):
        bars=[{"start":0},{"start":2}]
        lines=[{"start":-1,"end":3,"text":"opaque bad start"},{"start":1,"end":4.2,"text":"opaque bad end"},
               {"start":1,"end":1.5,"text":17},{"start":0,"end":0,"text":"opaque initial"},{"start":3.9,"end":4,"text":"opaque tail"}]
        apply_lyrics_to_bars(bars,lines,4)
        self.assertEqual([b["lyrics"] for b in bars],["opaque initial","opaque tail"])
