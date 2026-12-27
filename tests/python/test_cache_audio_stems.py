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
    def test_unchanged_file_with_distinct_creation_and_write_times(self):
        # Windows Python 3.12 can report birth time for stat().st_ctime
        # but change time for fstat().st_ctime on the same open file.
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "take.wav"
            path.write_bytes(b"unchanged")
            os.utime(path, (1600000000, 1600000000))
            self.assertEqual(cache.file_fingerprint(path)["size"], 9)

    def test_handle_change_during_hash_is_still_rejected(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "take.wav"
            path.write_bytes(b"unchanged")
            before = path.stat()
            after = SimpleNamespace(st_dev=before.st_dev, st_ino=before.st_ino, st_size=before.st_size,
                                    st_mtime_ns=before.st_mtime_ns, st_ctime_ns=before.st_ctime_ns + 1)
            with patch.object(os, "fstat", side_effect=[before, after]):
                with self.assertRaisesRegex(RuntimeError, "Source changed"):
                    cache.file_fingerprint(path)

    def test_analysis_cache_rejects_cross_mode_source_and_valid_json_mutation(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR":directory}):
            root=Path(directory)
            source=root/"song.bin";source.write_bytes(b"A")
            another=root/"other.bin";another.write_bytes(b"B")
            payload={"analysis_engine":{},"duration":11,"bars":[]}
            cache.write_analysis_cache(source,payload,"zero")
            saved=cache.analysis_cache_path(source,"zero")
            original=saved.read_bytes()
            wrong_mode=cache.analysis_cache_path(source,"pre-roll")
            wrong_source=cache.analysis_cache_path(another,"zero")
            wrong_mode.write_bytes(original)
            wrong_source.write_bytes(original)
            self.assertIsNone(cache.read_analysis_cache(source,"pre-roll"))
            self.assertIsNone(cache.read_analysis_cache(another,"zero"))
            damaged=json.loads(original)
            damaged["duration"]=12
            saved.write_text(json.dumps(damaged))
            self.assertIsNone(cache.read_analysis_cache(source,"zero"))
            saved.write_bytes(original)
            result=cache.read_analysis_cache(source,"zero")
            self.assertEqual(result["duration"],11)
            self.assertNotIn("_cache_receipt",result)
            self.assertEqual(saved.read_bytes(),original)
            self.assertNotIn("_cache_receipt",payload)

    def test_source_rewrite_during_cache_serialization_keeps_previous_published_payload(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ,{"CHORDPILOT_CACHE_DIR":directory}):
            source=Path(directory)/"source.bin"; source.write_bytes(b"source-A")
            key=cache.cache_key(source)
            cache.write_analysis_cache(source,{"analysis_engine":{},"marker":"old"},"fast",source_key=key)
            final=cache.analysis_cache_path(source,"fast",source_key=key); prior=final.read_bytes()
            dump=json.dump
            def mutate(*args,**kwargs):
                result=dump(*args,**kwargs)
                stat=source.stat();source.write_bytes(b"source-B");os.utime(source,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                return result
            with patch.object(cache.json,"dump",side_effect=mutate),self.assertRaisesRegex(RuntimeError,"Source changed"):
                cache.write_analysis_cache(source,{"analysis_engine":{},"marker":"new"},"fast",source_key=key)
            self.assertEqual(final.read_bytes(),prior)
            self.assertFalse(list(final.parent.glob("*.tmp")))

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

    def test_invalid_optional_history_directory_does_not_block_core_caches(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR":directory}):
            root=Path(directory)
            (root/"history").write_text("occupied")
            self.assertEqual(cache.cache_root(),root)
            for child in ("analysis","decoded","stems"):
                self.assertTrue((root/child).is_dir())
            source=root/"source.bin";source.write_bytes(b"A")
            cache.write_analysis_cache(source,{"analysis_engine":{},"duration":1},"fast")
            self.assertEqual(cache.read_analysis_cache(source)["duration"],1)
            cache.append_history({"title":"valid"})
            self.assertEqual((root/"history").read_text(),"occupied")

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

    def test_same_size_restored_mtime_cannot_reuse_stale_audio_caches(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            source = Path(directory) / "same.bin"
            source.write_bytes(b"source-A")
            before = source.stat()
            first = cache.cache_key(source)
            decoded = cache.decoded_wav_cache_path(source, 22050)
            stereo = stems.demucs_source_wav_path(source, 44100)
            separated = cache.stems_cache_dir(source)
            cache.write_analysis_cache(source, {"analysis_engine": {}, "duration": 3})
            source.write_bytes(b"source-B")
            os.utime(source, ns=(before.st_atime_ns, before.st_mtime_ns))
            self.assertEqual(source.stat().st_size, before.st_size)
            self.assertEqual(source.stat().st_mtime_ns, before.st_mtime_ns)
            self.assertNotEqual(cache.cache_key(source), first)
            self.assertNotEqual(cache.decoded_wav_cache_path(source, 22050), decoded)
            self.assertNotEqual(stems.demucs_source_wav_path(source, 44100), stereo)
            self.assertNotEqual(cache.stems_cache_dir(source), separated)
            self.assertIsNone(cache.read_analysis_cache(source))

    def test_analysis_rewrite_cannot_publish_old_evidence_under_new_identity(self):
        import chordpilot_analysis as analysis
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            source = Path(directory) / "same.bin"
            source.write_bytes(b"source-A")
            old_stat = source.stat()
            def estimate(*args):
                value = source.read_bytes().decode()
                if value == "source-A":
                    source.write_bytes(b"source-B")
                    os.utime(source, ns=(old_stat.st_atime_ns, old_stat.st_mtime_ns))
                return {"duration": 4, "tempo": 120, "key": "C", "bars": [{"number": 1, "start": 0, "chord": "N.C.", "notes": value}]}
            with patch.object(analysis, "estimate_builtin", side_effect=estimate), patch.object(analysis, "waveform_peaks", return_value=[]):
                with self.assertRaisesRegex(RuntimeError, "Source changed"):
                    analysis.analyze(str(source), "fast", {"known_key": "C"})
                fresh = analysis.analyze(str(source), "fast", {"known_key": "C"})
                warm = analysis.analyze(str(source), "fast", {"known_key": "C"})
                self.assertEqual(fresh["bars"][0]["notes"], "source-B")
                self.assertEqual(warm["bars"][0]["notes"], "source-B")
                self.assertEqual(warm["analysis_engine"]["cache"], "analysis cache hit")

    def test_structure_rewrite_cannot_publish_old_evidence_under_new_identity(self):
        import chordpilot_structure as structure
        import numpy as np
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            source = Path(directory) / "same.bin"
            source.write_bytes(b"source-A")
            old_stat = source.stat()
            def estimate(*args):
                value = source.read_bytes().decode()
                if value == "source-A":
                    source.write_bytes(b"source-B")
                    os.utime(source, ns=(old_stat.st_atime_ns, old_stat.st_mtime_ns))
                return {"analysis": {"evidence_marker": value}}
            with patch("chordpilot_audio.load_audio", return_value=(np.zeros(2), 1)), patch.object(structure, "analyze_structure_audio", side_effect=estimate):
                with self.assertRaisesRegex(RuntimeError, "Source changed"):
                    structure.analyze_structure(source)
                fresh = structure.analyze_structure(source)
                warm = structure.analyze_structure(source)
                self.assertEqual(fresh["analysis"]["evidence_marker"], "source-B")
                self.assertEqual(warm["analysis"]["evidence_marker"], "source-B")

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

    def test_unavailable_diagnostic_history_does_not_discard_valid_analysis_or_cache(self):
        import chordpilot_analysis as analysis
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR":directory}):
            root=Path(directory);source=root/"song.bin";source.write_bytes(b"opaque")
            history=cache.cache_root()/"history"/"analysis-history.jsonl"
            # An occupied path deterministically reproduces unwritable history
            # on POSIX and Windows without requiring elevated privileges.
            history.mkdir()
            prediction={"duration":4,"tempo":120,"key":"C","bars":[{"number":1,"start":0,"chord":"N.C."}]}
            with patch.object(analysis,"estimate_builtin",return_value=prediction) as infer, patch.object(analysis,"waveform_peaks",return_value=[]):
                first=analysis.analyze(str(source),"fast",{"known_key":"C"})
                second=analysis.analyze(str(source),"fast",{"known_key":"C"})
                self.assertEqual(first["bars"],second["bars"])
                self.assertEqual(infer.call_count,1)
                self.assertEqual(second["analysis_engine"]["cache"],"analysis cache hit")
                self.assertTrue(history.is_dir())
                history.rmdir()
                retry=analysis.analyze(str(source),"fast",{"known_key":"C"})
                self.assertEqual(retry["bars"],first["bars"])
                self.assertEqual(infer.call_count,1)
                self.assertEqual(len(history.read_text().splitlines()),1)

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
    def test_valid_pcm_cache_with_swapped_same_size_bytes_must_be_regenerated(self):
        from types import SimpleNamespace
        import numpy as np
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            source = Path(directory) / "input.bin"
            source.write_bytes(b"opaque decoder input")
            def write_pcm(output, rate, channels, sample):
                with wave.open(str(output), "wb") as wav:
                    wav.setparams((channels, 2, rate, 0, "NONE", "not compressed"))
                    wav.writeframes(struct.pack("<h", sample) * 32 * channels)
            def mono_decode(command, **kwargs):
                write_pcm(command[-1], 22050, 1, 123)
                return SimpleNamespace(returncode=0, stderr="", stdout="")
            def stereo_decode(path, output, rate, channels):
                write_pcm(output, rate, channels, 456)
            for role in ("mono", "stereo"):
                with self.subTest(role=role):
                    if role == "mono":
                        dest = cache.decoded_wav_cache_path(source, 22050)
                        rate, channels = 22050, 1
                        load = lambda: audio.load_audio(source)[0]
                        decoder_patch = patch.object(audio.subprocess, "run", side_effect=mono_decode)
                    else:
                        dest = stems.demucs_source_wav_path(source, 44100)
                        rate, channels = 44100, 2
                        load = lambda: stems.load_demucs_mix(source, 44100)
                        decoder_patch = patch.object(stems, "decode_to_wav", side_effect=stereo_decode)
                    with patch.object(audio, "resolve_ffmpeg", return_value="ffmpeg"), decoder_patch as decoder:
                        first = load()
                        self.assertEqual(decoder.call_count, 1)
                        self.assertTrue(np.array_equal(first, load()))
                        self.assertEqual(decoder.call_count, 1)
                        before = dest.stat()
                        write_pcm(dest, rate, channels, -100)
                        os.utime(dest, ns=(before.st_atime_ns, before.st_mtime_ns))
                        self.assertEqual(dest.stat().st_size, before.st_size)
                        self.assertTrue(audio.valid_cached_pcm_wav(dest, rate, channels))
                        repaired = load()
                        self.assertTrue(np.array_equal(first, repaired))
                        self.assertEqual(decoder.call_count, 2)
                        self.assertTrue(np.array_equal(first, load()))
                        self.assertEqual(decoder.call_count, 2)

    def test_decode_receipt_migration_interruption_and_cross_source_pair(self):
        from types import SimpleNamespace
        import numpy as np
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root = Path(directory)
            a, b = root / "a.bin", root / "b.bin"
            a.write_bytes(b"A")
            b.write_bytes(b"B")
            # Legacy valid-looking PCM must not be accepted and remains intact.
            legacy = root / "decoded" / f"{cache.cache_key(a)}-22050.wav"
            legacy.parent.mkdir(exist_ok=True)
            def write_pcm(output, sample):
                with wave.open(str(output), "wb") as wav:
                    wav.setparams((1, 2, 22050, 0, "NONE", "not compressed"))
                    wav.writeframes(struct.pack("<h", sample) * 32)
            write_pcm(legacy, -11)
            before = legacy.read_bytes()
            def decode(command, **kwargs):
                write_pcm(command[-1], 123 if Path(command[command.index("-i") + 1]) == a else 456)
                return SimpleNamespace(returncode=0, stderr="", stdout="")
            with patch.object(audio, "resolve_ffmpeg", return_value="ffmpeg"), patch.object(audio.subprocess, "run", side_effect=decode) as decoder:
                first_a, _ = audio.load_audio(a)
                first_b, _ = audio.load_audio(b)
                self.assertFalse(np.array_equal(first_a, first_b))
                self.assertEqual(legacy.read_bytes(), before)
                pa, pb = cache.decoded_wav_cache_path(a, 22050), cache.decoded_wav_cache_path(b, 22050)
                pa.write_bytes(pb.read_bytes())
                audio.decoded_receipt_path(pa).write_bytes(audio.decoded_receipt_path(pb).read_bytes())
                repaired, _ = audio.load_audio(a)
                self.assertTrue(np.array_equal(repaired, first_a))
                self.assertEqual(decoder.call_count, 3)
                # Interrupted publication after waveform rename, before receipt.
                audio.decoded_receipt_path(pa).unlink()
                replace = Path.replace
                def interrupted(path, target):
                    if Path(target) == audio.decoded_receipt_path(pa):
                        raise OSError("interrupted receipt publication")
                    return replace(path, target)
                with patch.object(Path, "replace", interrupted):
                    with self.assertRaisesRegex(OSError, "interrupted receipt"):
                        audio.load_audio(a)
                self.assertFalse(audio.decoded_receipt_path(pa).exists())
                recovered, _ = audio.load_audio(a)
                self.assertTrue(np.array_equal(recovered, first_a))
                self.assertEqual(decoder.call_count, 5)
                self.assertTrue(np.array_equal(audio.load_audio(a)[0], first_a))
                self.assertEqual(decoder.call_count, 5)
                self.assertEqual(legacy.read_bytes(), before)

    def test_decoded_waveform_mutation_during_read_is_rejected(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            source=Path(directory)/"take.bin"
            source.write_bytes(b"A")
            def decode(command, **kwargs):
                with wave.open(command[-1], "wb") as wav:
                    wav.setparams((1,2,22050,0,"NONE","not compressed"))
                    wav.writeframes(bytes(64))
                return SimpleNamespace(returncode=0,stderr="",stdout="")
            with patch.object(audio, "resolve_ffmpeg", return_value="ffmpeg"), patch.object(audio.subprocess, "run", side_effect=decode):
                audio.load_audio(source)
                dest=cache.decoded_wav_cache_path(source,22050)
                read=audio.read_complete_wav
                def changed(path):
                    result=read(path)
                    old=Path(path).stat()
                    with Path(path).open("r+b") as handle:
                        handle.seek(-2,2)
                        handle.write(b"\x01\x00")
                    os.utime(path, ns=(old.st_atime_ns,old.st_mtime_ns))
                    return result
                with patch.object(audio, "read_complete_wav", side_effect=changed):
                    with self.assertRaisesRegex(RuntimeError,"Source changed"):
                        audio.load_audio(source)
                self.assertEqual(float(audio.load_audio(source)[0][-1]),0)
                self.assertTrue(audio.verified_decoded_identity(dest,22050,1,cache.cache_key(source)))

    def test_failed_decoders_do_not_publish_partial_mono_or_stereo_cache(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            source = Path(directory) / "input.bin"
            source.write_bytes(b"opaque decoder input")
            mono = cache.decoded_wav_cache_path(source, 22050)
            stereo = stems.demucs_source_wav_path(source, 44100)
            def fail_command(command, **kwargs):
                Path(command[-1]).write_bytes(b"partial")
                return SimpleNamespace(returncode=1, stderr="decode failed", stdout="")
            def fail_decode(path, output, sr, channels):
                output.write_bytes(b"partial")
                raise RuntimeError("decode failed")
            with patch.object(audio, "resolve_ffmpeg", return_value="ffmpeg"), patch.object(audio.subprocess, "run", side_effect=fail_command):
                with self.assertRaisesRegex(RuntimeError, "decode failed"):
                    audio.load_audio(source)
            self.assertFalse(mono.exists())
            with patch.object(stems, "decode_to_wav", side_effect=fail_decode):
                with self.assertRaisesRegex(RuntimeError, "decode failed"):
                    stems.load_demucs_mix(source, 44100)
            self.assertFalse(stereo.exists())

    def test_invalid_cached_decode_is_not_reused_and_source_mutation_does_not_publish(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            source = Path(directory) / "input.bin"
            source.write_bytes(b"source-A")
            dest = cache.decoded_wav_cache_path(source, 22050)
            dest.write_bytes(b"partial")
            def decoded(command, **kwargs):
                with wave.open(command[-1], "wb") as output:
                    output.setparams((1, 2, 22050, 0, "NONE", "not compressed"))
                    output.writeframes(b"\x00\x00" * 16)
                return SimpleNamespace(returncode=0, stderr="", stdout="")
            with patch.object(audio, "resolve_ffmpeg", return_value="ffmpeg"), patch.object(audio.subprocess, "run", side_effect=decoded) as decoder:
                result, sr = audio.load_audio(source)
                self.assertEqual((len(result), sr), (16, 22050))
                decoder.assert_called_once()
            dest.unlink()
            def changed(command, **kwargs):
                status = decoded(command, **kwargs)
                source.write_bytes(b"source-B")
                return status
            with patch.object(audio, "resolve_ffmpeg", return_value="ffmpeg"), patch.object(audio.subprocess, "run", side_effect=changed):
                with self.assertRaisesRegex(RuntimeError, "Source changed"):
                    audio.load_audio(source)
            self.assertFalse(dest.exists())

    def test_iso_file_type_box_must_fit_and_not_override_wave_magic(self):
        from chordpilot_wav import has_iso_media_header
        with tempfile.TemporaryDirectory() as directory:
            p = Path(directory) / "recording.wav"
            for bad in [b"RIFFftypWAVE" + bytes(40), b"RF64ftypWAVE" + bytes(40),
                        (24).to_bytes(4, "big") + b"ftypM4A ", (7).to_bytes(4, "big") + b"ftypM4A " + bytes(20)]:
                with self.subTest(header=bad[:12]):
                    p.write_bytes(bad)
                    self.assertFalse(has_iso_media_header(p))
            p.write_bytes((1).to_bytes(4,"big") + b"ftyp" + (24).to_bytes(8,"big") + b"M4A " + bytes(4))
            self.assertTrue(has_iso_media_header(p))

    def test_iso_media_with_wav_suffix_uses_same_decoder_and_clock_as_m4a(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR":directory}):
            root=Path(directory)
            original=b"\x00\x00\x00\x18ftypM4A "+bytes(16)
            def convert(args, **kwargs):
                with wave.open(str(args[-1]), "wb") as dst:
                    dst.setparams((1, 2, 22050, 0, "NONE", "not compressed"))
                    dst.writeframes(bytes(44100))
                return type("OK", (), {"returncode": 0})()
            for name in ("source.m4a", "同 名.wav"):
                with self.subTest(name=name):
                    src=root/name; src.write_bytes(original)
                    with patch.object(audio, "resolve_ffmpeg", return_value="host-ffmpeg"), patch.object(audio.subprocess, "run", side_effect=convert):
                        data,sr=audio.load_audio(src,target_sr=22050)
                        self.assertEqual((len(data),sr),(22050,22050))
                        self.assertEqual(audio.audio_duration(src),1)
                    self.assertEqual(src.read_bytes(),original)

    def test_truncated_wav_does_not_become_partial_analysis_or_claim_header_duration(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/"truncated.wav"
            with wave.open(str(path),"wb") as wav:
                wav.setparams((1,2,22050,0,"NONE","not compressed"))
                wav.writeframes(b"\x00\x00"*22050)
            path.write_bytes(path.read_bytes()[:-1000])
            with self.assertRaisesRegex(RuntimeError,"truncated|incomplete|EOF"):
                audio.load_audio(path)
            with self.assertRaisesRegex(RuntimeError,"truncated|incomplete|EOF"):
                audio.audio_duration(path)

    def test_short_data_chunk_with_consistent_outer_riff_length(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "cut.wav"
            with wave.open(str(path), "wb") as wav:
                wav.setparams((1, 2, 22050, 0, "NONE", "not compressed"))
                wav.writeframes(bytes(44100))
            cut = bytearray(path.read_bytes()[:-1000])
            struct.pack_into("<I", cut, 4, len(cut) - 8)
            path.write_bytes(cut)
            for read in (audio.load_audio, audio.audio_duration):
                with self.subTest(read=read.__name__), self.assertRaisesRegex(RuntimeError, "truncated|incomplete"):
                    read(path)
            self.assertFalse(audio.valid_cached_pcm_wav(path, 22050, 1))

    def test_both_backend_ffmpeg_decoders_reject_partial_success(self):
        from types import SimpleNamespace
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR":directory}):
            source=Path(directory)/"opaque.bin";source.write_bytes(b"opaque")
            def command(args, **kwargs):
                if "-xerror" not in args or "-abort_on" not in args:
                    channels=int(args[args.index("-ac")+1]);rate=int(args[args.index("-ar")+1])
                    with wave.open(args[-1],"wb") as wav:
                        wav.setparams((channels,2,rate,0,"NONE","not compressed"))
                        wav.writeframes(b"\x00\x00"*channels*16)
                    return SimpleNamespace(returncode=0,stderr="",stdout="")
                return SimpleNamespace(returncode=1,stderr="partial decode rejected",stdout="")
            with patch.object(audio,"resolve_ffmpeg",return_value="ffmpeg"), patch.object(stems,"resolve_ffmpeg",return_value="ffmpeg"), patch.object(audio.subprocess,"run",side_effect=command):
                with self.assertRaisesRegex(RuntimeError,"partial decode"):
                    audio.load_audio(source)
                with self.assertRaisesRegex(RuntimeError,"partial decode"):
                    stems.load_demucs_mix(source,44100)

    def test_audio_duration_reads_wave_header_and_falls_back(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "tone.wav"
            with wave.open(str(path), "wb") as handle:
                handle.setnchannels(1)
                handle.setsampwidth(2)
                handle.setframerate(8000)
                handle.writeframes(struct.pack("<" + "h" * 8000, *([0] * 8000)))
            with patch.object(audio, "load_audio", side_effect=RuntimeError("no scipy")) as loader:
                self.assertEqual(audio.audio_duration(path), 1.0)
                loader.assert_not_called()
                self.assertEqual(audio.audio_duration(Path(directory) / "missing.mp3"), 180.0)

    def test_present_failed_or_empty_decode_has_no_fallback_duration(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "present.mp3"
            source.write_bytes(b"invalid audio")
            with patch.object(audio, "load_audio", side_effect=RuntimeError("partial decode rejected")):
                with self.assertRaisesRegex(RuntimeError, "partial decode"):
                    audio.audio_duration(source)
            with patch.object(audio, "load_audio", return_value=([], 22050)):
                with self.assertRaisesRegex(RuntimeError, "no decoded audio"):
                    audio.audio_duration(source)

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
    def test_stem_receipt_binds_metadata_to_exact_bytes(self):
        import hashlib
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/"stem.wav"
            path.write_bytes(b"take-one")
            with patch.object(stems,"audio_duration",return_value=1), patch.object(stems,"waveform_peaks",return_value=[]):
                receipt = stems.stem_info("drums",path)
            self.assertEqual(receipt.get("content_sha256"),hashlib.sha256(b"take-one").hexdigest())
            def replaced(_):
                path.write_bytes(b"take-two")
                return []
            with patch.object(stems,"audio_duration",return_value=1), patch.object(stems,"waveform_peaks",side_effect=replaced):
                with self.assertRaisesRegex(RuntimeError,"changed"):
                    stems.stem_info("drums",path)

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
                 patch.object(stems, "stem_info", side_effect=lambda name, p: {"name": name, "path": str(p), "content_sha256": cache.file_fingerprint(p)["sha256"]}):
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
                 patch.object(stems, "stem_info", side_effect=lambda name, p: {"name": name, "path": str(p), "content_sha256": cache.file_fingerprint(p)["sha256"]}):
                options = {"demucs_model": "htdemucs_6s", "vocal_separator": "roformer", "dereverb": True}
                res = stems.run_demucs(song, options)
                cached = stems.run_demucs(song, options)

            self.assertTrue(res["ok"])
            self.assertEqual(res["model"], "htdemucs_6s")
            selected_model = sep_mock.call_args.args[2]
            self.assertEqual(res["vocal_model"], Path(selected_model).name)
            self.assertEqual((cached["model"], cached["vocal_model"]), (res["model"], res["vocal_model"]))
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
                 patch.object(stems, "stem_info", side_effect=lambda name, path: {"name": name, "path": str(path), "content_sha256": cache.file_fingerprint(path)["sha256"]}):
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
                 patch.object(stems, "stem_info", side_effect=lambda name, p: {"name": name, "path": str(p), "content_sha256": cache.file_fingerprint(p)["sha256"]}):
                res_auto = stems.run_demucs(song)
            sep_mock.assert_called_once()
            self.assertIn("roformer", res_auto["engine"])

            with patch.object(stems, "stems_cache_dir", return_value=root / "cache2"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "resolve_audio_separator_command", return_value=None), \
                 patch.object(stems, "separate_with_audio_separator") as sep_none_mock, \
                 patch.object(stems, "run_demucs_internal", side_effect=fake_internal), \
                 patch.object(stems, "stem_info", side_effect=lambda name, p: {"name": name, "path": str(p), "content_sha256": cache.file_fingerprint(p)["sha256"]}):
                res_fallback = stems.run_demucs(song)
            sep_none_mock.assert_not_called()
            self.assertEqual(res_fallback["engine"], "demucs htdemucs_6s internal")

    def test_demucs_env_strips_pythonhome_and_pythonpath(self):
        with patch.dict(os.environ, {"PYTHONHOME": "C:\\QGIS\\Python312", "PYTHONPATH": "C:\\QGIS\\lib"}, clear=False), \
             patch.object(stems, "resolve_ffmpeg", return_value=None):
            env = stems.demucs_env()
        self.assertNotIn("PYTHONHOME", env)
        self.assertNotIn("PYTHONPATH", env)


class CoherentStemBundlesTests(unittest.TestCase):
    def test_cache_discovery_does_not_mix_groups_or_borrow_optional_stems(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            leftover = root / "aaa-partial"
            wrong_song = root / "bbb-other"
            good = root / "zzz-complete"
            for folder, names in [(leftover, ("vocals", "piano")), (wrong_song, ("drums", "bass")),
                                  (good, ("vocals", "drums", "bass", "other", "guitar"))]:
                folder.mkdir()
                for name in names:
                    (folder / f"{name}.wav").touch()
            found = stems.find_existing_stems(root, include_aux=True)
            self.assertEqual(set(found), {"vocals", "drums", "bass", "other", "guitar"})
            self.assertTrue(all(path.parent == good for path in found.values()))

    def test_incomplete_directories_never_form_a_successful_cache_hit(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for key, names in [("a", ("vocals", "drums")), ("b", ("bass", "other"))]:
                folder = root / key
                folder.mkdir()
                for name in names:
                    (folder / f"{name}.wav").touch()
            found = stems.find_existing_stems(root)
            self.assertEqual(set(found), {"vocals", "drums"})
            self.assertEqual(len({p.parent for p in found.values()}), 1)

    def test_misaligned_auxiliary_does_not_label_raw_other_as_a_combined_bundle(self):
        import numpy as np
        from scipy.io import wavfile
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for name in ("vocals", "drums", "bass", "other", "guitar"):
                samples = np.zeros((20, 2), dtype=np.int16)
                wavfile.write(str(root / f"{name}.wav"), 16000 if name == "guitar" else 8000, samples)
            found = stems.find_existing_stems(root, include_aux=True)
            before = (root / "other.wav").read_bytes()
            with self.assertRaisesRegex(ValueError, "incompatible"):
                stems._merge_six_stem_accompaniment(found)
            self.assertEqual((root / "other.wav").read_bytes(), before)
            self.assertFalse((root / "other_residual.wav").exists())
            with self.assertRaisesRegex(RuntimeError, "Incomplete stem bundle"):
                stems._build_stems_payload("cached", root, found)

    @staticmethod
    def write_bundle(folder, names):
        import numpy as np
        from scipy.io import wavfile
        folder.mkdir(parents=True, exist_ok=True)
        for name in names:
            wavfile.write(str(folder / f"{name}.wav"), 8000, np.full((20, 2), 1000, dtype=np.int16))
        return {name: folder / f"{name}.wav" for name in names}

    def test_merge_retries_after_either_rename_without_using_the_mix_as_its_source(self):
        from scipy.io import wavfile
        for target in ("other_residual.wav", "other.wav"):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                found = self.write_bundle(root, [*stems.STEM_NAMES, *stems.AUX_STEM_NAMES])
                original = found["other"].read_bytes()
                replace = Path.replace
                def interrupt(source, dest):
                    if Path(dest).name == target:
                        raise PermissionError("interrupted publication")
                    return replace(source, dest)
                with patch.object(Path, "replace", interrupt), self.assertRaises(PermissionError):
                    stems._merge_six_stem_accompaniment(found)
                stems._merge_six_stem_accompaniment(found)
                stems._merge_six_stem_accompaniment(found)
                self.assertEqual((root / "other_residual.wav").read_bytes(), original)
                self.assertTrue((wavfile.read(found["other"])[1] == 2999).all())

    def test_cold_reopen_after_interruption_never_returns_partially_mixed_stems(self):
        from scipy.io import wavfile
        for target in ("other_residual.wav", "other.wav"):
            with self.subTest(target=target), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                originals = []
                def separate(_source, dest, _model, **_kwargs):
                    found = self.write_bundle(dest / "song", [*stems.STEM_NAMES, *stems.AUX_STEM_NAMES])
                    originals.append(found["other"].read_bytes())
                opts = {"vocal_separator": "demucs"}
                replace = Path.replace
                def interrupt(src, dest):
                    if Path(dest).name == target:
                        raise PermissionError(target)
                    return replace(src, dest)
                with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                     patch.object(stems, "ensure_demucs_available"), \
                     patch.object(stems, "run_demucs_internal", side_effect=separate) as separator:
                    with patch.object(Path, "replace", interrupt), self.assertRaises(PermissionError):
                        stems.run_demucs(root / "song.wav", opts)
                    reopened = stems.run_demucs(root / "song.wav", opts)
                    cached = stems.run_demucs(root / "song.wav", opts)
                    self.assertEqual(separator.call_count, 2)
                self.assertEqual(cached["engine"], "demucs cached")
                self.assertEqual(reopened["stems"], cached["stems"])
                paths = {s["name"]: Path(s["path"]) for s in [*cached["stems"], *cached["extra_stems"]]}
                self.assertTrue((wavfile.read(paths["other"])[1] == 2999).all())
                self.assertEqual(paths["other_residual"].read_bytes(), originals[0])

    def test_legacy_four_stems_are_reused_unchanged_but_ambiguous_six_are_not(self):
        from scipy.io import wavfile
        for six in (False, True):
            with self.subTest(six=six), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                legacy = root / "cache" / "htdemucs_6s" / "song"
                found = self.write_bundle(legacy, [*stems.STEM_NAMES, *(stems.AUX_STEM_NAMES if six else [])])
                if six:
                    # Indistinguishable from the old interrupted patch: mixed 'other', missing residual.
                    sr, track = wavfile.read(found["other"])
                    wavfile.write(str(found["other"]), sr, track * 3 - 1)
                before = {k: p.read_bytes() for k, p in found.items()}
                def separate(_source, dest, _model, **_kwargs):
                    self.write_bundle(dest / "fresh", [*stems.STEM_NAMES, *stems.AUX_STEM_NAMES])
                with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                     patch.object(stems, "ensure_demucs_available"), \
                     patch.object(stems, "run_demucs_internal", side_effect=separate) as separator:
                    payload = stems.run_demucs(root / "song.wav", {"vocal_separator": "demucs"})
                self.assertEqual(before, {k: p.read_bytes() for k, p in found.items()})
                self.assertEqual(separator.call_count, int(six))
                self.assertEqual("extra_stems" in payload, six)
                if six:
                    residual = next(s for s in payload["extra_stems"] if s["name"] == "other_residual")
                    self.assertTrue((wavfile.read(residual["path"])[1] == 1000).all())

    def test_stem_cache_does_not_publish_after_original_is_replaced(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root = Path(directory)
            song = root / "song.bin"
            song.write_bytes(b"source-A")
            cache_before = cache.stems_cache_dir(song)
            def separation(path, dest, *args):
                leaf = dest / "take"
                leaf.mkdir(parents=True)
                found = {}
                for name in stems.STEM_NAMES:
                    found[name] = leaf / (name + ".wav")
                    found[name].write_bytes(path.read_bytes())
                path.write_bytes(b"source-B")
                return "mock separator", found
            with patch.object(stems, "_separate_stems", side_effect=separation), patch.object(stems, "stem_info", side_effect=lambda name,path: {"name":name,"path":str(path)}):
                with self.assertRaisesRegex(RuntimeError, "Source changed"):
                    stems.run_demucs(song, {"vocal_separator": "demucs"})
            self.assertFalse(any(cache_before.rglob("bass.wav")))
            self.assertFalse(any(cache.stems_cache_dir(song).rglob("bass.wav")))

    def test_cli_fallback_does_not_leave_partial_shared_decode(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root = Path(directory)
            source = root / "song.bin"
            source.write_bytes(b"opaque source")
            decoded = stems.demucs_source_wav_path(source, 44100)
            def fail(source, output, rate, channels):
                output.write_bytes(b"partial")
                raise RuntimeError("decode failed")
            with patch.object(stems, "ensure_demucs_available"), patch.object(stems, "resolve_demucs_command", return_value=["demucs"]), patch.object(stems, "run_demucs_internal", side_effect=RuntimeError("internal failure")), patch.object(stems, "decode_to_wav", side_effect=fail):
                with self.assertRaisesRegex(RuntimeError, "decode failed"):
                    stems._separate_stems(source,root/"private", "htdemucs", None, None, "htdemucs")
            self.assertFalse(decoded.exists())

    def test_legacy_four_stem_inventory_is_not_rebound_during_metadata_read(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root=Path(directory)
            song=root/"song.bin"
            song.write_bytes(b"source")
            legacy=cache.stems_cache_dir(song)/"htdemucs_6s"/"nested"
            self.write_bundle(legacy,stems.STEM_NAMES)
            bass=legacy/"bass.wav"
            original=bass.read_bytes()
            original_stat=bass.stat()
            info=stems.stem_info
            def late_change(name,path):
                result=info(name,path)
                if name=="other":
                    with bass.open("r+b") as handle:
                        handle.seek(-2,2)
                        handle.write(b"\x01\x00")
                    os.utime(bass,ns=(original_stat.st_atime_ns,original_stat.st_mtime_ns))
                return result
            with patch.object(stems,"stem_info",side_effect=late_change):
                with self.assertRaisesRegex(RuntimeError,"bundle changed"):
                    stems.run_demucs(song,{"vocal_separator":"demucs"})
            bass.write_bytes(original)
            recovered=stems.run_demucs(song,{"vocal_separator":"demucs"})
            self.assertTrue(recovered["ok"])
            self.assertEqual(next(row["content_sha256"] for row in recovered["stems"] if row["name"]=="bass"),cache.file_fingerprint(bass)["sha256"])
            self.assertFalse((legacy/stems.STEM_INVENTORY).exists())

    def test_cli_fallback_rejects_decoded_input_mutation_before_publication(self):
        from subprocess import CompletedProcess
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root=Path(directory)
            song=root/"song.bin"
            song.write_bytes(b"original source")
            before=song.read_bytes()
            def write_decode(source, output, rate, channels):
                with wave.open(str(output), "wb") as wav:
                    wav.setparams((channels,2,rate,0,"NONE","not compressed"))
                    wav.writeframes(bytes(128))
            change=True
            def cli(cmd, **kwargs):
                decoded=Path(cmd[-1])
                if change:
                    old=decoded.stat()
                    with decoded.open("r+b") as handle:
                        handle.seek(-2,2)
                        handle.write(b"\x01\x00")
                    os.utime(decoded,ns=(old.st_atime_ns,old.st_mtime_ns))
                self.write_bundle(Path(cmd[cmd.index("--out") + 1])/"z",stems.STEM_NAMES)
                return CompletedProcess(cmd,0,"","")
            with patch.object(stems,"ensure_demucs_available"), patch.object(stems,"resolve_demucs_command",return_value=["demucs"]), patch.object(stems,"resolve_demucs_device",return_value="cpu"), patch.object(stems,"run_demucs_internal",side_effect=RuntimeError("internal unavailable")), patch.object(stems,"decode_to_wav",side_effect=write_decode) as decoder, patch.object(stems.subprocess,"run",side_effect=cli):
                with self.assertRaisesRegex(RuntimeError,"Source changed"):
                    stems.run_demucs(song,{"vocal_separator":"demucs"})
                self.assertFalse(any(cache.stems_cache_dir(song).rglob("stem-inventory.json")))
                self.assertEqual(song.read_bytes(),before)
                # A bad external CLI must not poison the verified decoded cache.
                # Copying the staging input also avoids unlink/link ctime churn.
                decoded=stems.demucs_decoded_source(song,44100)
                identity=cache.file_fingerprint(decoded)
                self.assertEqual(decoder.call_count,1)
                with wave.open(str(decoded),"rb") as wav:
                    self.assertEqual(wav.readframes(wav.getnframes()),bytes(128))
                change=False
                result=stems.run_demucs(song,{"vocal_separator":"demucs"})
                self.assertTrue(result["ok"])
                self.assertEqual(decoder.call_count,1)
                self.assertEqual(cache.file_fingerprint(decoded),identity)
                warm=stems.run_demucs(song,{"vocal_separator":"demucs"})
                self.assertEqual(warm["stems"],result["stems"])
                self.assertEqual(decoder.call_count,1)

    def test_cli_fallback_does_not_publish_files_abandoned_by_the_internal_attempt(self):
        from subprocess import CompletedProcess
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root = Path(directory)
            song = root / "song.wav"
            song.touch()
            def fail_internal(_input, output, _model, **_kwargs):
                self.write_bundle(output / "a", stems.STEM_NAMES)
                raise RuntimeError("simulated internal error after writing four files")
            def decode_fixture(source, output, rate, channels):
                with wave.open(str(output), "wb") as wav:
                    wav.setparams((channels, 2, rate, 0, "NONE", "not compressed"))
                    wav.writeframes(bytes(128))
            def complete_cli(cmd, **kwargs):
                self.write_bundle(Path(cmd[cmd.index("--out") + 1]) / "z", [*stems.STEM_NAMES, *stems.AUX_STEM_NAMES])
                return CompletedProcess(cmd, 0, "", "")
            with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "resolve_demucs_command", return_value=["demucs"]), \
                 patch.object(stems, "decode_to_wav", side_effect=decode_fixture), \
                 patch.object(stems, "resolve_demucs_device", return_value="cpu"), \
                 patch.object(stems, "run_demucs_internal", side_effect=fail_internal), \
                 patch.object(stems.subprocess, "run", side_effect=complete_cli):
                fresh = stems.run_demucs(song, {"vocal_separator": "demucs"})
                cached = stems.run_demucs(song, {"vocal_separator": "demucs"})
            self.assertEqual(cached["engine"], "demucs cached")
            self.assertEqual(fresh["extra_stems"], cached["extra_stems"])
            self.assertEqual({s["name"] for s in cached["extra_stems"]}, {"piano", "guitar", "other_residual"})


    def test_invalid_occupied_bundle_recovers_after_interrupted_publish(self):
        from scipy.io import wavfile
        for missing in ("bass.wav", "other_residual.wav"):
            with self.subTest(missing=missing), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                names = [*stems.STEM_NAMES, *stems.AUX_STEM_NAMES]
                opts = {"vocal_separator": "demucs"}

                def separate(_source, destination, _model, **_kwargs):
                    self.write_bundle(destination / "song", names)

                with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                     patch.object(stems, "ensure_demucs_available"), \
                     patch.object(stems, "run_demucs_internal", side_effect=separate) as demucs:
                    first = stems.run_demucs(root / "song.wav", opts)
                    initial = Path(first["directory"])
                    original = (initial / "other_residual.wav").read_bytes()
                    (initial / missing).unlink()  # Deliberate damage to this test fixture only.
                    survivors = {f.name: f.read_bytes() for f in initial.iterdir()}
                    with patch.object(Path, "rename", side_effect=PermissionError("interrupted")), \
                         self.assertRaisesRegex(PermissionError, "interrupted"):
                        stems.run_demucs(root / "song.wav", opts)
                    recovered = stems.run_demucs(root / "song.wav", opts)
                    warm = stems.run_demucs(root / "song.wav", opts)
                    self.assertEqual(demucs.call_count, 3)
                self.assertNotEqual(recovered["directory"], first["directory"])
                self.assertEqual(warm["engine"], "demucs cached")
                self.assertEqual(warm["stems"], recovered["stems"])
                self.assertEqual(warm["extra_stems"], recovered["extra_stems"])
                self.assertEqual({f.name: f.read_bytes() for f in initial.iterdir()}, survivors)
                paths = {s["name"]: Path(s["path"]) for s in warm["stems"] + warm["extra_stems"]}
                self.assertEqual(set(paths), {*names, "other_residual"})
                self.assertEqual(paths["other_residual"].read_bytes(), original)
                self.assertTrue((wavfile.read(paths["other"])[1] == 2999).all())

    def test_concurrent_recovery_preserves_and_reuses_complete_winner(self):
        import numpy as np
        from scipy.io import wavfile
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            opts = {"vocal_separator": "demucs"}
            names = [*stems.STEM_NAMES, *stems.AUX_STEM_NAMES]
            separator_calls = 0

            def separate(_source, destination, _model, **_kwargs):
                nonlocal separator_calls
                separator_calls += 1
                generated = self.write_bundle(destination / "song", names)
                # Distinguish the first recoverer's staged mix from the competitor's.
                wavfile.write(generated["bass"], 8000, np.full((20, 2), separator_calls, dtype=np.int16))

            def run():
                return stems.run_demucs(root / "song.wav", opts)

            real_rename = Path.rename
            competitor = []

            def publish_after_competitor(source, destination):
                if not competitor and separator_calls == 2:
                    with patch.object(Path, "rename", real_rename):
                        competitor.append(run())
                return real_rename(source, destination)

            with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "run_demucs_internal", side_effect=separate):
                damaged = Path(run()["directory"])
                (damaged / "bass.wav").unlink()
                with patch.object(Path, "rename", publish_after_competitor):
                    loser = run()
                warm = run()
            self.assertEqual(separator_calls, 3)
            self.assertEqual(loser["engine"], "demucs cached")
            self.assertEqual(loser["directory"], competitor[0]["directory"])
            self.assertEqual(warm["stems"], competitor[0]["stems"])
            recovered_bass = Path(loser["directory"]) / "bass.wav"
            self.assertTrue((wavfile.read(recovered_bass)[1] == 3).all())
            self.assertFalse((damaged / "bass.wav").exists())

    def test_publish_inventory_recovers_lost_optional_stems_but_accepts_real_subsets(self):
        from scipy.io import wavfile
        cases = (
            ((), ()),
            (("piano",), ()),
            (("piano", "guitar"), ()),
            (("piano", "guitar"), ("piano",)),
            (("piano", "guitar"), ("piano", "guitar")),
            (("piano",), ("piano", "other_residual")),
        )
        for auxiliaries, removed in cases:
            with self.subTest(auxiliaries=auxiliaries, removed=removed), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                names = [*stems.STEM_NAMES, *auxiliaries]
                opts = {"vocal_separator": "demucs"}
                with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                     patch.object(stems, "ensure_demucs_available"), \
                     patch.object(stems, "run_demucs_internal",
                                  side_effect=lambda _, dest, *a, **kw: self.write_bundle(dest / "song", names)) as demucs:
                    first = stems.run_demucs(root / "song.wav", opts)
                    damaged = Path(first["directory"])
                    for name in removed:
                        (damaged / f"{name}.wav").unlink()
                    remaining = {f.name: f.read_bytes() for f in damaged.glob("*.wav")}
                    recovered = stems.run_demucs(root / "song.wav", opts)
                    warm = stems.run_demucs(root / "song.wav", opts)
                self.assertEqual(demucs.call_count, 1 + bool(removed))
                self.assertEqual(warm["engine"], "demucs cached")
                self.assertEqual(recovered["stems"], warm["stems"])
                self.assertEqual(recovered.get("extra_stems"), warm.get("extra_stems"))
                self.assertEqual({f.name: f.read_bytes() for f in damaged.glob("*.wav")}, remaining)
                expected_extras = {*auxiliaries, "other_residual"} if auxiliaries else set()
                self.assertEqual({s["name"] for s in warm.get("extra_stems", [])}, expected_extras)
                sample = (1000, 1999, 2999)[len(auxiliaries)]
                other = next(s["path"] for s in warm["stems"] if s["name"] == "other")
                self.assertTrue((wavfile.read(other)[1] == sample).all())

    def test_manifest_loss_malformed_metadata_and_truncated_audio_are_not_cache_hits(self):
        for damage in ("missing inventory", "malformed inventory", "truncated bass", "same-size altered bass"):
            with self.subTest(damage=damage), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                options = {"vocal_separator": "demucs"}
                with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                     patch.object(stems, "ensure_demucs_available"), \
                     patch.object(stems, "run_demucs_internal", side_effect=lambda _, dest, *a, **kw:
                                  self.write_bundle(dest / "song", [*stems.STEM_NAMES, "guitar"])) as demucs:
                    first = stems.run_demucs(root / "song.wav", options)
                    path = Path(first["directory"])
                    if damage == "truncated bass":
                        bass = path / "bass.wav"
                        bass.write_bytes(bass.read_bytes()[:-4])
                    elif damage == "same-size altered bass":
                        bass = path / "bass.wav"
                        prior = bass.stat()
                        data = bytearray(bass.read_bytes())
                        data[-1] ^= 1
                        bass.write_bytes(data)
                        os.utime(bass, ns=(prior.st_atime_ns, prior.st_mtime_ns))
                    elif damage == "missing inventory":
                        (path / "stem-inventory.json").unlink(missing_ok=True)
                    else:
                        (path / "stem-inventory.json").write_text("{not json")
                    remaining = {f.name:f.read_bytes() for f in path.glob("*.wav")}
                    repaired = stems.run_demucs(root / "song.wav", options)
                    warm = stems.run_demucs(root / "song.wav", options)
                self.assertEqual({f.name:f.read_bytes() for f in path.glob("*.wav")}, remaining)
                self.assertEqual(demucs.call_count, 2)
                self.assertNotEqual(first["directory"], repaired["directory"])
                self.assertEqual(warm["engine"], "demucs cached")
                self.assertEqual(repaired["stems"], warm["stems"])

    def test_cached_bundle_mutation_during_receipt_handoff_cannot_relabel_a_published_take(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            song = root / "song.wav"
            song.write_bytes(b"original")
            opts = {"vocal_separator": "demucs"}
            real_info = stems.stem_info
            with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "run_demucs_internal", side_effect=lambda _, dest, *a, **kw:
                              self.write_bundle(dest / "song", stems.STEM_NAMES)):
                first = stems.run_demucs(song, opts)
                folder = Path(first["directory"])
                target = folder / "bass.wav"
                original = target.read_bytes()
                inventory = (folder / stems.STEM_INVENTORY).read_bytes()
                def changed(name, path):
                    row = real_info(name, path)
                    if name == "bass":
                        stamp = target.stat()
                        data = bytearray(original)
                        data[-1] ^= 1
                        target.write_bytes(data)
                        os.utime(target, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
                    return row
                with patch.object(stems, "stem_info", side_effect=changed):
                    with self.assertRaisesRegex(RuntimeError, "changed"):
                        stems.run_demucs(song, opts)
                self.assertEqual((folder / stems.STEM_INVENTORY).read_bytes(), inventory)
                self.assertNotEqual(target.read_bytes(), original)
                repaired = stems.run_demucs(song, opts)
                self.assertNotEqual(repaired["directory"], first["directory"])
                self.assertEqual(stems.run_demucs(song, opts)["stems"], repaired["stems"])

    def test_previous_versioned_cache_has_unknown_original_inventory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            old = root / "cache" / "bundles-v2" / "htdemucs_6s"
            archive = self.write_bundle(old, [*stems.STEM_NAMES, "guitar"])
            stems._merge_six_stem_accompaniment(archive)
            before = {f.name: f.read_bytes() for f in old.iterdir()}
            with patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "run_demucs_internal", side_effect=lambda _, dest, *a, **kw:
                              self.write_bundle(dest / "song", [*stems.STEM_NAMES, *stems.AUX_STEM_NAMES])) as demucs:
                published = stems.run_demucs(root / "song.wav", {"vocal_separator": "demucs"})
            demucs.assert_called_once()
            self.assertNotEqual(Path(published["directory"]), old)
            self.assertEqual({f.name: f.read_bytes() for f in old.iterdir()}, before)
            self.assertEqual({s["name"] for s in published["extra_stems"]}, {"piano", "guitar", "other_residual"})

    def test_run_demucs_internal_loads_each_stem_wav_once_and_logs_completion_once(self):
        import numpy as np
        import scipy.io.wavfile  # noqa: F401
        import scipy.signal  # noqa: F401
        import types

        class FakeTensor:
            def __init__(self, arr):
                self.arr = arr
            def mean(self, *args, **kwargs): return self
            def std(self): return 1.0
            def unsqueeze(self, dim): return self
            def detach(self): return self
            def cpu(self): return self
            def numpy(self): return self.arr
            def __sub__(self, other): return self
            def __truediv__(self, other): return self
            def __mul__(self, other): return self
            def __add__(self, other): return self
            def __getitem__(self, idx): return self

        class FakeModel:
            samplerate = 44100
            sources = ["vocals", "drums", "bass", "other"]
            def eval(self): return self
            def to(self, dev): return self

        fake_torch = types.SimpleNamespace(
            from_numpy=lambda arr: FakeTensor(arr),
            tensor=lambda v: v,
            no_grad=lambda: __import__("contextlib").nullcontext(),
            cuda=types.SimpleNamespace(is_available=lambda: False, empty_cache=lambda: None),
        )
        fake_apply = types.SimpleNamespace(apply_model=lambda *a, **kw: FakeTensor(np.zeros((2, 64), dtype=np.float32)))
        fake_pretrained = types.SimpleNamespace(get_model=lambda name: FakeModel())
        logs = []
        load_calls = []
        real_load = audio.load_audio

        def spy_load(path, target_sr=22050):
            load_calls.append(Path(path).name)
            return real_load(path, target_sr)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            song = root / "song.wav"
            song.write_bytes(b"orig")
            with patch.dict(sys.modules, {
                "torch": fake_torch,
                "demucs.apply": fake_apply,
                "demucs.pretrained": fake_pretrained,
            }), patch.object(stems, "stems_cache_dir", return_value=root / "cache"), \
                 patch.object(stems, "ensure_demucs_available"), \
                 patch.object(stems, "resolve_demucs_device", return_value="cpu"), \
                 patch.object(stems, "load_demucs_mix", return_value=np.zeros((2, 64), dtype=np.float32)), \
                 patch.object(stems, "log", side_effect=logs.append), \
                 patch.object(audio, "load_audio", side_effect=spy_load):
                result = stems.run_demucs(song, {"demucs_model": "htdemucs", "vocal_separator": "demucs"})
        self.assertTrue(result["ok"])
        self.assertEqual(logs.count("stems: separation complete"), 1)
        self.assertEqual(sorted(load_calls), ["bass.wav", "drums.wav", "other.wav", "vocals.wav"])

if __name__ == "__main__":
    unittest.main()
