from contextlib import redirect_stderr
import io
import os
import sys
import wave
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

BACKEND = Path(__file__).resolve().parents[2] / "backend"
sys.path.insert(0, str(BACKEND))

import chordpilot_analysis as analysis


class AnalysisUtilityTests(unittest.TestCase):
    def test_fast_optional_vocal_lyrics_cache_is_bound_to_generated_source_receipt(self):
        import hashlib,json
        with tempfile.TemporaryDirectory() as directory,patch.dict(os.environ,{"CHORDPILOT_CACHE_DIR":directory}):
            root=Path(directory);source=root/"song.bin";source.write_bytes(b"source")
            vocal=root/"generated-vocal.wav";vocal.write_bytes(b"voice-A")
            def lyrics(*_):
                return {"ok":True,"source":"vocals stem","source_path":str(vocal),
                    "source_content_sha256":hashlib.sha256(vocal.read_bytes()).hexdigest(),"lines":[],"engine":"fixture"}
            opts={"known_key":"C","lyrics_enabled":True,"lyrics_source":"vocals","structure_enabled":False}
            builtin={"duration":4,"tempo":120,"key":"C","bars":[{"number":1,"start":0,"chord":"N.C."}]}
            with patch.object(analysis,"estimate_builtin",return_value=builtin),patch.object(analysis,"waveform_peaks",return_value=[]),patch.object(analysis,"generate_lyrics_reference",side_effect=lyrics) as infer:
                first=analysis.analyze(str(source),"fast",opts)
                warm=analysis.analyze(str(source),"fast",opts)
                self.assertEqual(first["lyrics"],warm["lyrics"]);self.assertEqual(infer.call_count,1)
                stat=vocal.stat();vocal.write_bytes(b"voice-B");os.utime(vocal,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                fresh=analysis.analyze(str(source),"fast",opts)
                self.assertNotEqual(fresh["lyrics"]["source_content_sha256"],first["lyrics"]["source_content_sha256"])
                self.assertEqual(infer.call_count,2)
                cache=list((root/"analysis").glob("*.json"))[0];prior=cache.read_bytes();dump=json.dump
                def mutate(payload,*args,**kwargs):
                    value=dump(payload,*args,**kwargs)
                    if isinstance(payload,dict) and payload.get("lyrics",{}).get("ok"):
                        current=vocal.stat();vocal.write_bytes(b"voice-C");os.utime(vocal,ns=(current.st_atime_ns,current.st_mtime_ns))
                    return value
                with patch.object(analysis,"read_analysis_cache",return_value=None),patch.object(json,"dump",side_effect=mutate):
                    with self.assertRaisesRegex(RuntimeError,"Lyrics source changed"):
                        analysis.analyze(str(source),"fast",opts)
                self.assertEqual(cache.read_bytes(),prior)
                self.assertFalse(list(cache.parent.glob("*.tmp")))

    def test_structure_failure_keeps_successful_chords_and_reports_unavailability(self):
        builtin={'duration':4,'tempo':120,'key':'G','bars':[{'number':1,'start':0,'chord':'G'}]}
        with patch.object(analysis,'estimate_builtin',return_value=builtin), \
             patch.object(analysis,'analyze_structure',side_effect=RuntimeError('feature extraction failed')), \
             patch.object(analysis,'waveform_peaks',return_value=[]), patch.object(analysis,'append_history'), \
             patch.object(analysis.Path,'is_file',return_value=True), patch.object(analysis,'source_identity',return_value={'source_hash':'current-content'}):
            result=analysis.analyze('missing.wav','fast',{'structure_enabled':True,'use_cache':False})
        self.assertEqual(result['bars'][0]['chord'],'G')
        self.assertEqual(result['structure']['analysis']['status'],'unavailable')
        self.assertIn('feature extraction failed',result['structure']['analysis']['diagnostics'])
        self.assertEqual(result['structure']['analysis'].get('source_hash'),'current-content')

    def test_cache_disabled_decodes_a_present_source_without_a_missing_file_warning(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict(
            os.environ, {"CHORDPILOT_CACHE_DIR": directory}
        ):
            source = Path(directory) / "present.wav"
            with wave.open(str(source), "wb") as sound:
                sound.setparams((1, 2, 22050, 0, "NONE", "not compressed"))
                sound.writeframes(b"\x00\x00" * 44100)
            live_log, missing_log = io.StringIO(), io.StringIO()
            with redirect_stderr(live_log):
                decoded = analysis.analyze(str(source), "fast", {"use_cache": False})
            with redirect_stderr(missing_log):
                missing = analysis.analyze(str(source.with_name("missing.wav")), "fast", {"use_cache": False})
            self.assertEqual(decoded["analysis_engine"]["duration"], "decoded audio")
            self.assertEqual(missing["analysis_engine"]["duration"], "fallback")
            self.assertIn("source file not found", missing_log.getvalue())
            self.assertNotIn("source file not found", live_log.getvalue())

    def test_parse_beats_per_bar(self):
        self.assertEqual(analysis.parse_beats_per_bar("7/8"), 7)
        self.assertEqual(analysis.parse_beats_per_bar("0/4"), 1)
        self.assertEqual(analysis.parse_beats_per_bar("bad"), 4)

    def test_drafts_do_not_invent_song_form_or_repeat_signs(self):
        bars = analysis.build_bars(100, 120, "4/4", None)
        self.assertTrue(all(bar.section == "Unlabelled" for bar in bars))
        self.assertTrue(all(not bar.repeat_start and not bar.repeat_end for bar in bars))

    def test_build_bars_uses_grid_and_caps_count(self):
        bars = analysis.build_bars(10, 120, "4/4", None)
        self.assertEqual(len(bars), 5)
        self.assertEqual([bar.number for bar in bars], list(range(1, 6)))
        self.assertEqual([bar.start for bar in bars], [0.0, 2.0, 4.0, 6.0, 8.0])
        self.assertTrue(all(bar.start < 10 for bar in bars))
        self.assertEqual([bar.start for bar in analysis.build_bars(1.1,120,"4/4",None)],[0.0])
        self.assertEqual(len(analysis.build_bars(10000, 60, "4/4", None)), 160)

    def test_build_bars_uses_sufficient_beat_grid(self):
        beats = [index * 0.5 for index in range(12)]
        bars = analysis.build_bars(20, 120, "4/4", beats)
        self.assertEqual([bar.start for bar in bars], [0.0, 2.0, 4.0])

    def test_high_quality_source_selection(self):
        source = Path("mix.wav")
        paths = {"other": Path("other.wav"), "bass": Path("bass.wav"), "vocals": Path("vocals.wav")}
        self.assertEqual(analysis.select_high_quality_chord_source(source, paths, {"chord_source": "auto"}), (paths["other"], "other/accompaniment stem"))
        self.assertEqual(analysis.select_high_quality_chord_source(source, paths, {"chord_source": "bass"}), (paths["bass"], "bass stem (explicit)"))
        self.assertEqual(analysis.select_high_quality_chord_source(source, paths, {"chord_source": "full_mix"}), (source, "full mix (explicit)"))
        self.assertEqual(analysis.select_high_quality_chord_source(source, {}, {"chord_source": "auto"}), (source, "full mix fallback"))

    def test_complete_stems_checks_names_status_and_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            stem_rows = []
            for name in analysis.STEM_NAMES:
                path = root / f"{name}.wav"
                path.write_bytes(b"fixture")
                stem_rows.append({"name": name, "path": str(path)})
            self.assertTrue(analysis.has_complete_stems({"stems": {"ok": True, "stems": stem_rows}}))
            self.assertFalse(analysis.has_complete_stems({"stems": {"ok": False, "stems": stem_rows}}))
            self.assertFalse(analysis.has_complete_stems({"stems": {"ok": True, "stems": stem_rows[:-1]}}))
            (root / "vocals.wav").write_bytes(b"")
            self.assertFalse(analysis.has_complete_stems({"stems": {"ok": True, "stems": stem_rows}}))
            (root / "vocals.wav").unlink()
            self.assertFalse(analysis.has_complete_stems({"stems": {"ok": True, "stems": stem_rows}}))

    def test_required_stems_failure_is_not_silently_downgraded(self):
        with patch.object(analysis, "estimate_with_librosa", return_value={}), \
             patch.object(analysis, "run_demucs", side_effect=RuntimeError("demucs unavailable")), \
             patch.object(analysis, "append_history"), \
             patch.object(analysis, "read_analysis_cache", return_value=None):
            with self.assertRaisesRegex(RuntimeError, "Stem separation failed"):
                analysis.analyze("missing.wav", "high-quality", {"require_stems": True, "use_cache": False})

    def test_optional_stems_failure_falls_back_to_fast_analysis(self):
        builtin = {"duration": 4, "tempo": 100, "key": "G", "bars": [{"number": 1, "start": 0, "chord": "G"}], "beat_times": [0, 0.6]}
        with patch.object(analysis, "estimate_with_librosa", return_value={}), \
             patch.object(analysis, "run_demucs", side_effect=RuntimeError("offline")), \
             patch.object(analysis, "estimate_builtin", return_value=builtin), \
             patch.object(analysis, "waveform_peaks", return_value=[0.5]), \
             patch.object(analysis, "append_history"):
            result = analysis.analyze("missing.wav", "high-quality", {"use_cache": False})
        self.assertEqual(result["key"], "G")
        self.assertEqual(result["analysis_engine"]["mode"], "high-quality")
        self.assertFalse(result["stems"]["ok"])
        self.assertEqual(result["bars"][0]["chord"], "G")

    def test_fast_analysis_failure_returns_editable_no_chord_draft(self):
        with patch.object(analysis, "estimate_with_librosa", return_value={}), \
             patch.object(analysis, "estimate_builtin", side_effect=RuntimeError("decode failed")), \
             patch.object(analysis, "audio_duration", return_value=8), \
             patch.object(analysis, "waveform_peaks", return_value=[]), \
             patch.object(analysis, "append_history"):
            result = analysis.analyze("missing.wav", "fast", {"use_cache": False})
        self.assertEqual([bar["start"] for bar in result["bars"]], [0., 2., 4., 6.])
        self.assertTrue(all(bar["chord"] == "N.C." for bar in result["bars"]))
        self.assertIn("decode failed", result["bars"][0]["notes"])

    def test_corrupt_present_recording_never_becomes_a_guessed_duration_draft(self):
        import chordpilot_audio as audio
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "present-but-invalid.mp3"
            source.write_bytes(b"invalid audio")
            with patch.object(analysis, "estimate_builtin", side_effect=RuntimeError("partial decode rejected")), \
                 patch.object(analysis, "estimate_with_librosa", return_value={}), \
                 patch.object(audio, "load_audio", side_effect=RuntimeError("partial decode rejected")), \
                 patch.object(analysis, "waveform_peaks", return_value=[]), \
                 patch.object(analysis, "append_history") as history:
                with self.assertRaisesRegex(RuntimeError, "partial decode"):
                    analysis.analyze(str(source), "fast", {"known_key": "C", "use_cache": False})
                history.assert_not_called()

    def test_known_key_takes_precedence(self):
        builtin = {"duration": 4, "tempo": 120, "key": "G", "bars": [{"number": 1, "start": 0, "chord": "C"}]}
        with patch.object(analysis, "estimate_with_librosa", return_value={}), \
             patch.object(analysis, "estimate_builtin", return_value=builtin), \
             patch.object(analysis, "waveform_peaks", return_value=[]), \
             patch.object(analysis, "append_history"):
            result = analysis.analyze("missing.wav", "fast", {"known_key": "Bb minor", "use_cache": False})
        self.assertEqual(result["key"], "Bbm")
        self.assertEqual(result["analysis_engine"]["key"], "known preset")


    def test_g_flat_override_preserves_chart_spelling_not_detector_inputs(self):
        builtin = {"duration": 4, "tempo": 120, "key": "F#", "bars": [{"number": 1, "start": 0, "chord": "F#6/9/C#"}]}
        with patch.object(analysis, "estimate_with_librosa", return_value={}), \
             patch.object(analysis, "estimate_builtin", return_value=builtin) as detect, \
             patch.object(analysis, "waveform_peaks", return_value=[]), \
             patch.object(analysis, "append_history"):
            sharp = analysis.analyze("missing.wav", "fast", {"known_key": "F#", "use_cache": False})
            sharp_call = detect.call_args
            for requested in ("Gb", "G♭ major"):
                with self.subTest(requested=requested):
                    flat = analysis.analyze("missing.wav", "fast", {"known_key": requested, "use_cache": False})
                    self.assertEqual(detect.call_args, sharp_call)
                    self.assertEqual(flat["key"], "Gb")
                    self.assertEqual(flat["analysis_engine"]["options"]["known_key"], "Gb")
                    self.assertEqual(flat["bars"], sharp["bars"])
            self.assertEqual(sharp["key"], "F#")

    def test_high_quality_logs_estimated_key_alongside_known_key(self):
        import numpy as np
        logs = []
        samples = np.zeros(22050 * 2, dtype=np.float32)
        stems_result = {"stems": [{"name": "drums", "path": "d.wav"}, {"name": "other", "path": "o.wav"}]}
        with patch.object(analysis, "load_audio", return_value=(samples, 22050)), \
             patch.object(analysis, "audio_duration", return_value=2.0), \
             patch.object(analysis, "estimate_rhythm", return_value={"tempo": 120, "tempo_exact": 120.0, "beat_times": [0.0, 0.5, 1.0, 1.5]}), \
             patch.object(analysis, "estimate_bars_from_audio", return_value=[{"number": 1, "start": 0.0, "_chroma": np.ones(12)}]), \
             patch.object(analysis, "duration_weighted_cell_chroma", return_value=np.ones(12)), \
             patch.object(analysis, "estimate_key_from_chroma", return_value="D"), \
             patch.object(analysis, "normalize_bars_chords"), \
             patch.object(analysis, "attach_timed_chord_events"), \
             patch.object(analysis, "log", side_effect=logs.append):
            result = analysis.estimate_high_quality_from_stems(Path("song.wav"), stems_result, {"known_key": "Bm"})
        self.assertEqual(result["key"], "Bm")
        self.assertIn("analysis: using known key Bm; estimate was D; bars 1", logs)


if __name__ == "__main__":
    unittest.main()

class HighQualityCacheIdentityTests(unittest.TestCase):
    def test_pre_receipt_hq_cache_restores_only_verified_component_hashes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "mix.wav"
            source.write_bytes(b"master")
            rows = []
            for name in [*analysis.STEM_NAMES, "piano"]:
                file = root / (name + ".wav")
                file.write_bytes(name.encode())
                rows.append({"name": name, "path": str(file)})
            stems = {"ok": True, "stems": rows[:-1], "extra_stems": rows[-1:]}
            identities = analysis.analysis_stem_fingerprints(stems)
            cached = {"stems": stems, "_cache_stem_fingerprints": identities}
            with patch.object(analysis, "read_analysis_cache", return_value=cached), \
                 patch.object(analysis, "append_history"), patch.object(analysis, "run_demucs") as prepare:
                chart = analysis.analyze(str(source), "hq")
                prepare.assert_not_called()
                self.assertNotIn("_cache_stem_fingerprints", chart)
                bundle = chart["stems"]
                self.assertEqual([r.get("content_sha256") for r in bundle["stems"] + bundle["extra_stems"]],
                                 [item["identity"]["sha256"] for item in identities])

    def test_hq_rejects_replacement_between_preparation_and_estimation(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "mix.wav"
            source.write_bytes(b"master")
            rows = []
            for name in analysis.STEM_NAMES:
                file = root / (name + ".wav")
                file.write_bytes(b"take-one")
                rows.append({"name": name, "path": str(file),
                             "content_sha256": analysis.file_fingerprint(file)["sha256"]})
            (root / "bass.wav").write_bytes(b"take-two")
            with patch.object(analysis, "run_demucs", return_value={"ok": True, "stems": rows}), \
                 patch.object(analysis, "estimate_high_quality_from_stems", side_effect=AssertionError("stale input")) as estimate:
                with self.assertRaisesRegex(RuntimeError, "changed"):
                    analysis.analyze(str(source), "hq", {"require_stems": True, "use_cache": False})
                estimate.assert_not_called()

    def test_pre_roll_correction_does_not_reuse_the_old_sample_clock(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / "mix.wav"
            source.write_bytes(b"master")
            opts = {"analysis_start": .14, "structure_enabled": False, "known_key": "C"}
            def legacy_key(options):
                suffix = analysis.options_cache_suffix(analysis.normalize_analysis_options(options))
                return (f"fast-{suffix}-waveform-v2-spectrum-v3-tail-v1-pitches-v1-overtones-v1"
                        f"-low-reference-v2-bass-f0-v2-rhythm-v2-opening-v1-structure-{analysis.STRUCTURE_VERSION}")
            with patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}), \
                 patch.object(analysis, "waveform_peaks", return_value=[]), \
                 patch.object(analysis, "estimate_builtin", return_value={
                     "duration": 2, "tempo": 120, "bars": [{"number": 1, "start": .14, "chord": "N.C."}]
                 }) as estimate:
                for settings in (opts, {}):
                    analysis.write_analysis_cache(source, {"analysis_engine": {}, "old_clock": True}, legacy_key(settings))
                self.assertTrue(analysis.analyze(str(source), "fast")["old_clock"])
                first = analysis.analyze(str(source), "fast", opts)
                self.assertNotIn("old_clock", first)
                self.assertEqual(analysis.analyze(str(source), "fast", opts)["bars"], first["bars"])
                estimate.assert_called_once()

    def test_stem_replacement_invalidates_cached_hq_even_without_require_stems(self):
        import os
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root = Path(directory); source = root / "original.bin"; source.write_bytes(b"original")
            rows = []
            for name in analysis.STEM_NAMES:
                p = root / (name + ".wav"); p.write_bytes(b"first take"); rows.append({"name":name,"path":str(p)})
            bundle = {"ok":True,"stems":rows}
            bass = root / "bass.wav"
            calls = []
            def estimate(*args):
                calls.append(bass.read_bytes())
                return {"duration":4,"tempo":120,"key":"C","bars":[{"number":1,"start":0,"chord":"N.C.","notes":bass.read_bytes().decode()}]}
            with patch.object(analysis,"run_demucs",return_value=bundle), patch.object(analysis,"estimate_high_quality_from_stems",side_effect=estimate), patch.object(analysis,"waveform_peaks",return_value=[]):
                opts={"known_key":"C","structure_enabled":False}
                first=analysis.analyze(str(source),"hq",opts)
                warm=analysis.analyze(str(source),"hq",opts)
                self.assertEqual(first["bars"],warm["bars"])
                self.assertEqual(len(calls),1)
                stat=bass.stat();bass.write_bytes(b"other take");os.utime(bass,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                fresh=analysis.analyze(str(source),"hq",opts)
                self.assertEqual(fresh["bars"][0]["notes"],"other take")
                self.assertEqual(len(calls),2)

    def test_hq_stem_replaced_during_cache_serialization_keeps_previous_payload(self):
        import json
        with tempfile.TemporaryDirectory() as directory,patch.dict(os.environ,{"CHORDPILOT_CACHE_DIR":directory}):
            root=Path(directory);source=root/"mix.bin";source.write_bytes(b"original")
            stems=[]
            for name in analysis.STEM_NAMES:
                file=root/(name+".wav");file.write_bytes(b"component-A");stems.append({"name":name,"path":str(file)})
            result={"duration":4,"tempo":120,"key":"C","bars":[{"start":0,"number":1,"chord":"N.C."}]}
            opts={"known_key":"C","structure_enabled":False,"use_cache":True}
            with patch.object(analysis,"run_demucs",return_value={"ok":True,"stems":stems}),patch.object(analysis,"estimate_high_quality_from_stems",return_value=result),patch.object(analysis,"waveform_peaks",return_value=[]):
                analysis.analyze(str(source),"hq",opts)
                cache=list((root/"analysis").glob("*.json"))[0]; prior=cache.read_bytes()
                dump=json.dump
                def mutate(payload,*args,**kwargs):
                    outcome=dump(payload,*args,**kwargs)
                    if isinstance(payload,dict) and "_cache_stem_fingerprints" in payload:
                        file=root/"bass.wav";stat=file.stat();file.write_bytes(b"component-B");os.utime(file,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                    return outcome
                with patch.object(analysis,"read_analysis_cache",return_value=None),patch.object(json,"dump",side_effect=mutate):
                    with self.assertRaisesRegex(RuntimeError,"Stem files changed"):
                        analysis.analyze(str(source),"hq",opts)
                self.assertEqual(cache.read_bytes(),prior)
                self.assertFalse(list(cache.parent.glob("*.tmp")))

    def test_hq_does_not_publish_when_a_selected_stem_changes_during_estimation(self):
        import os
        with tempfile.TemporaryDirectory() as directory, patch.dict(os.environ, {"CHORDPILOT_CACHE_DIR": directory}):
            root=Path(directory);source=root/"original.bin";source.write_bytes(b"original")
            rows=[]
            for name in analysis.STEM_NAMES:
                p=root/(name+".wav");p.write_bytes(b"first take");rows.append({"name":name,"path":str(p)})
            def estimate(*args):
                (root/"bass.wav").write_bytes(b"other take")
                return {"duration":4,"tempo":120,"key":"C","bars":[{"number":1,"start":0,"chord":"N.C."}]}
            with patch.object(analysis,"run_demucs",return_value={"ok":True,"stems":rows}), patch.object(analysis,"estimate_high_quality_from_stems",side_effect=estimate), patch.object(analysis,"waveform_peaks",return_value=[]):
                with self.assertRaisesRegex(RuntimeError,"[Ss]tem.*changed"):
                    analysis.analyze(str(source),"hq",{"known_key":"C","structure_enabled":False})
                self.assertFalse(list((root/"analysis").glob("*.json")))

class FallbackClockCacheTests(unittest.TestCase):
    def test_legacy_guessed_clock_cache_does_not_hide_corrupt_present_source(self):
        with tempfile.TemporaryDirectory() as directory:
            source=Path(directory)/"recording.bin";source.write_bytes(b"bad")
            cached={"duration":180,"analysis_engine":{"duration":"fallback"},"bars":[]}
            with patch.object(analysis,"read_analysis_cache",return_value=cached), \
                 patch.object(analysis,"audio_duration",side_effect=RuntimeError("partial decode rejected")), \
                 patch.object(analysis,"append_history") as history:
                with self.assertRaisesRegex(RuntimeError,"partial decode"):
                    analysis.analyze(str(source),"fast")
                history.assert_not_called()

    def test_valid_fallback_cache_is_reused_only_when_duration_matches(self):
        with tempfile.TemporaryDirectory() as directory:
            source=Path(directory)/"recording.bin";source.write_bytes(b"fixture")
            builtin={"duration":4,"tempo":120,"key":"C","bars":[{"number":1,"start":0,"chord":"N.C."}]}
            for old_duration in [4,180]:
                cached={"duration":old_duration,"analysis_engine":{"duration":"fallback"},"bars":[]}
                with patch.object(analysis,"read_analysis_cache",return_value=cached), \
                     patch.object(analysis,"audio_duration",return_value=4.0), \
                     patch.object(analysis,"estimate_builtin",return_value=builtin) as estimate, \
                     patch.object(analysis,"waveform_peaks",return_value=[]), \
                     patch.object(analysis,"append_history"),patch.object(analysis,"write_analysis_cache"):
                    result=analysis.analyze(str(source),"fast",{"known_key":"C","structure_enabled":False})
                self.assertEqual(result["duration"],4)
                self.assertEqual(estimate.call_count,0 if old_duration == 4 else 1)


    def test_fallback_cache_with_bars_outside_matching_recording_duration_is_recomputed(self):
        with tempfile.TemporaryDirectory() as directory:
            source=Path(directory)/"recording.bin";source.write_bytes(b"fixture")
            cached={"duration":10,"analysis_engine":{"duration":"fallback"},"bars":[{"start":x} for x in range(0,16,2)]}
            with patch.object(analysis,"read_analysis_cache",return_value=cached), \
                 patch.object(analysis,"audio_duration",return_value=10.0), \
                 patch.object(analysis,"estimate_builtin",side_effect=RuntimeError("estimator unavailable")), \
                 patch.object(analysis,"estimate_with_librosa",return_value={}), \
                 patch.object(analysis,"waveform_peaks",return_value=[]), \
                 patch.object(analysis,"append_history"), patch.object(analysis,"write_analysis_cache"):
                result=analysis.analyze(str(source),"fast",{"known_key":"C","structure_enabled":False})
            self.assertEqual([bar["start"] for bar in result["bars"]],[0.,2.,4.,6.,8.])
            self.assertTrue(all(bar.get("chord")=="N.C." for bar in result["bars"]))

    def test_copied_legacy_cache_cannot_override_explicit_request_clock_and_source(self):
        from chordpilot_cache import analysis_cache_path
        cases=[
            ({"analysis_start":.14},{"options":{"analysis_start":0}},False),
            ({"analysis_start":.14},{"options":{"analysis_start":.2}},False),
            ({"analysis_start":.14},{},False),
            ({"analysis_start":.14},{"options":{"analysis_start":.14}},True),
            ({},{"options":{"analysis_start":.14}},False),
            ({},{"options":{}},True),
            ({},{},True),
            ({},{"options":{"bar_phase":1}},False),
            ({},{"mode":"high-quality"},False),
        ]
        for requested,engine,eligible in cases:
            with self.subTest(requested=requested,engine=engine),tempfile.TemporaryDirectory() as directory,patch.dict(os.environ,{"CHORDPILOT_CACHE_DIR":directory}):
                source=Path(directory)/"recording.bin";source.write_bytes(b"fixture")
                request={"known_key":"C","structure_enabled":False,**requested}
                suffix=analysis.options_cache_suffix(analysis.normalize_analysis_options(request))
                mode=(f"fast-{suffix}-waveform-v2-spectrum-v3-tail-v1-pitches-v1-overtones-v1"
                    f"-low-reference-v2-bass-f0-v2-rhythm-v2-opening-v1-structure-{analysis.STRUCTURE_VERSION}")
                if requested.get("analysis_start"):mode+="-sample-start-v2"
                # A copied, unreceipted historical payload placed into the
                # current request's cache slot: only metadata can catch it.
                old={"duration":4,"analysis_engine":engine,"source_path":str(source),"bars":[],"legacy_marker":True}
                cache=analysis_cache_path(source,mode);cache.write_text(__import__("json").dumps(old))
                builtin={"duration":4,"tempo":120,"key":"C","bars":[{"number":1,"start":requested.get("analysis_start",0),"chord":"N.C."}]}
                with patch.object(analysis,"estimate_builtin",return_value=builtin) as estimate,patch.object(analysis,"waveform_peaks",return_value=[]),patch.object(analysis,"append_history"):
                    result=analysis.analyze(str(source),"fast",request)
                self.assertEqual(bool(result.get("legacy_marker")),eligible)
                self.assertEqual(estimate.call_count,0 if eligible else 1)

    def test_explicit_different_legacy_cache_source_path_is_recomputed(self):
        from chordpilot_cache import analysis_cache_path
        for source_matches in (False,True):
            with self.subTest(source_matches=source_matches),tempfile.TemporaryDirectory() as directory,patch.dict(os.environ,{"CHORDPILOT_CACHE_DIR":directory}):
                source=Path(directory)/"recording.bin";source.write_bytes(b"fixture")
                opts={"known_key":"C","structure_enabled":False}
                suffix=analysis.options_cache_suffix(analysis.normalize_analysis_options(opts))
                mode=(f"fast-{suffix}-waveform-v2-spectrum-v3-tail-v1-pitches-v1-overtones-v1"
                    f"-low-reference-v2-bass-f0-v2-rhythm-v2-opening-v1-structure-{analysis.STRUCTURE_VERSION}")
                old={"duration":4,"analysis_engine":{},"source_path":str(source.parent/"sub"/".."/source.name if source_matches else source.with_name("other.bin")),"bars":[],"legacy_marker":True}
                analysis_cache_path(source,mode).write_text(__import__("json").dumps(old))
                with patch.object(analysis,"estimate_builtin",return_value={"duration":4,"tempo":120,"key":"C","bars":[{"number":1,"start":0,"chord":"N.C."}]}),patch.object(analysis,"waveform_peaks",return_value=[]),patch.object(analysis,"append_history"):
                    result=analysis.analyze(str(source),"fast",opts)
                self.assertEqual(bool(result.get("legacy_marker")),source_matches)
