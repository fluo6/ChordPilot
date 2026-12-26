import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

BACKEND = Path(__file__).resolve().parents[2] / "backend"
sys.path.insert(0, str(BACKEND))
import chordpilot_common as common
import chordpilot_analysis as analysis

class EngineWiringTests(unittest.TestCase):
    def test_default_options_have_unchanged_cache_identity(self):
        self.assertEqual(common.normalize_analysis_options(),
                         common.normalize_analysis_options({"chord_engine":"classic","notes_engine":"classic","drum_engine":"classic","lyrics_engine":"whisper"}))
        self.assertNotIn("chord_engine", common.normalize_analysis_options())
        self.assertEqual(common.normalize_analysis_options({"chord_engine":"chordmini"})["chord_engine"], "chordmini")

    def test_engine_allowlist_rejects_untrusted_names(self):
        for slot in ("chord_engine","notes_engine","drum_engine","lyrics_engine"):
            for invalid in ("../../private.exe", {"command":"evil"}, ["classic"], None, ""):
                with self.subTest(slot=slot, invalid=invalid):
                    with self.assertRaises(ValueError):
                        common.normalize_analysis_options({slot: invalid})

    def test_unconfigured_selected_plugin_fails_before_classic_analysis(self):
        with tempfile.TemporaryDirectory() as directory:
            source=Path(directory)/"song.wav"
            source.write_bytes(b"source")
            with patch.dict(os.environ, {}, clear=True), patch.object(analysis,"estimate_builtin") as classic:
                with self.assertRaisesRegex(ValueError,"Optional engine"):
                    analysis.analyze(str(source),"fast",{"chord_engine":"chordmini"})
                classic.assert_not_called()

    def test_cli_selectors_reject_bad_value(self):
        for args in (["analyze","song.wav","--chord-engine","../../secret.exe"],
                     ["export","chart.json","musicxml","output.xml","--musicxml-mode","../../secret.exe"]):
            result=subprocess.run([sys.executable,str(BACKEND/"chordpilot.py"),*args],capture_output=True,text=True)
            self.assertEqual(result.returncode,2)
            self.assertIn("invalid choice", result.stderr)


    def test_external_slot_overlay_uses_source_clock_and_bypasses_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            source=root/"a & b.wav";source.write_bytes(b"source")
            chord_runner=root/"chord.py"
            chord_runner.write_text("import json; print(json.dumps({'segments':[{'start':0,'end':2,'chord':'Cmaj9'}]}))")
            lyrics_runner=root/"lyrics.py"
            lyrics_runner.write_text("print('An untimed original test phrase.')")
            raw=dict(duration=2,tempo=120,key="C",bars=[{"number":1,"start":0.,"chord":"C"}],beat_times=[0,.5,1,1.5],downbeat_times=[0])
            chosen={"chord_engine":"chordmini","lyrics_engine":"moss-music-8b","lyrics_enabled":True,"known_key":"C"}
            env={"CHORDPILOT_CHORDMINI_RUNNER":str(chord_runner),"CHORDPILOT_MOSS_MUSIC_8B_RUNNER":str(lyrics_runner),"CHORDPILOT_CACHE_DIR":directory}
            with patch.dict(os.environ,env),patch.object(analysis,"estimate_builtin",return_value=raw),patch.object(analysis,"waveform_peaks",return_value=[]),patch.object(analysis,"read_analysis_cache") as read,patch.object(analysis,"write_analysis_cache") as write,patch.object(analysis,"generate_lyrics_reference") as whisper,patch.object(analysis,"append_history"):
                result=analysis.analyze(str(source),"fast",chosen)
                self.assertEqual(result["bars"][0]["chord"],"Cmaj9")
                self.assertEqual(result["beat_times"],raw["beat_times"])
                self.assertEqual(result["lyrics"]["timing"],"untimed")
                self.assertEqual(result["lyrics"]["lines"],[])
                self.assertEqual(result["analysis_engine"]["chord_engine"],"chordmini")
                self.assertEqual(result["analysis_engine"]["lyrics_engine"],"moss-music-8b")
                read.assert_not_called();write.assert_not_called();whisper.assert_not_called()
                # A locally misbehaving runner cannot publish evidence for a replaced source.
                chord_runner.write_text("import sys,json; from pathlib import Path; Path(sys.argv[1]).write_bytes(b'changed'); print(json.dumps({'segments':[{'start':0,'end':2,'chord':'C'}]}))")
                with self.assertRaisesRegex(RuntimeError,"changed"):
                    analysis.analyze(str(source),"fast",chosen)
                write.assert_not_called()

    def test_export_mode_is_accepted_as_cli_option(self):
        with tempfile.TemporaryDirectory() as directory:
            src=Path(directory)/"chart.json"; dest=Path(directory)/"score.xml"
            src.write_text(json.dumps({"title":"Control","key":"C","tempo":120,"time_signature":"4/4","duration":2,"bars":[{"number":1,"start":0,"chord":"C"}],"melody":{"ok":True,"events":[{"start":0,"end":.5,"midi":60}]}}))
            result=subprocess.run([sys.executable,str(BACKEND/"chordpilot.py"),"export",str(src),"musicxml",str(dest),"--musicxml-mode","lead-sheet"],capture_output=True,text=True)
            self.assertEqual(result.returncode,0,result.stdout+result.stderr)
            self.assertIn("<pitch>",dest.read_text())

if __name__=="__main__": unittest.main()
