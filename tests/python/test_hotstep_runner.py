"""Command-contract fixtures for local HOT-Step-CPP wrappers; no models run."""
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

PATH=Path(__file__).resolve().parents[2]/"scripts/experimental/hotstep-runner.py"
spec=importlib.util.spec_from_file_location("hotstep_runner",PATH)
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class HotstepRunnerTests(unittest.TestCase):
    def run_contract(self,engine):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            source=root/"source & opaque.wav";source.write_bytes(b"opaque")
            exe=root/"tool.exe";exe.write_bytes(b"opaque");exe.chmod(0o755)
            models=root/"models";models.mkdir()
            env={"CHORDPILOT_HOTSTEP_ACE_TRAIN":str(exe),"CHORDPILOT_HOTSTEP_ACE_MIDI":str(exe),
                 "CHORDPILOT_HOTSTEP_ACE_CAPTION":str(exe),"CHORDPILOT_HOTSTEP_SHEETSAGE_MODELS":str(models),
                 "CHORDPILOT_HOTSTEP_DETTATO_MODELS":str(models),"CHORDPILOT_HOTSTEP_MOSS_MODELS":str(models)}
            (models/"moss-lm-q8_0.gguf").write_bytes(b"opaque")
            before=source.read_bytes()
            calls=[]
            def simulate(args,**kwargs):
                calls.append(args)
                self.assertFalse(kwargs["shell"])
                self.assertEqual(args[0],str(exe))
                if engine=="sheetsage2-refined":
                    self.assertEqual(args[1],"yue2-sheet")
                    self.assertIn("--refined",args)
                    self.assertNotIn("--melody-only",args)
                    self.assertNotIn("--key-mode",args)
                    manifest=Path(args[args.index("--manifest")+1])
                    data=json.loads(manifest.read_text(encoding="utf8"))
                    self.assertEqual(data,{"sources":[{"name":"input","source":str(source)}]})
                    data["sources"][0]["abc"]="opaque abc"
                    manifest.write_text(json.dumps(data),encoding="utf8")
                elif engine=="dettato":
                    self.assertEqual(args[args.index("--transcribe")+1],str(source))
                    self.assertIn("--jsonl",args)
                    kwargs["stdout"].write(b'{"type":"done","notes":0}\n')
                    Path(args[args.index("--out")+1]).write_bytes(b"opaque artifact")
                else:
                    self.assertEqual(args[args.index("--src-audio")+1],str(source))
                    self.assertEqual(args[args.index("--mode")+1],"lyrics")
                    self.assertEqual(args[args.index("--family")+1],"moss")
                    Path(args[args.index("-o")+1]).write_bytes("opaque transcript".encode("UTF-8"))
                return type("Result",(),{"returncode":0})()
            with patch.dict(os.environ,env,clear=True),patch.object(module.subprocess,"run",side_effect=simulate):
                data=module.run(engine,source)
            self.assertEqual(source.read_bytes(),before)
            self.assertEqual(len(calls),1)
            self.assertEqual(data.strip(),{"sheetsage2-refined":b"opaque abc","dettato":b'{"type":"done","notes":0}',"moss-music-8b":b"opaque transcript"}[engine])
    def test_sheet_contract(self):self.run_contract("sheetsage2-refined")
    def test_dettato_contract(self):self.run_contract("dettato")
    def test_moss_contract(self):self.run_contract("moss-music-8b")

    def test_non_wav_mp3_transcodes_to_temp_wav_without_modifying_original(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            source=root/"recording.m4a";source.write_bytes(b"opaque-m4a")
            exe=root/"tool.exe";exe.write_bytes(b"opaque");exe.chmod(0o755)
            models=root/"models";models.mkdir()
            env={"CHORDPILOT_HOTSTEP_ACE_MIDI":str(exe),"CHORDPILOT_HOTSTEP_DETTATO_MODELS":str(models)}
            calls=[]
            def simulate(args,**kwargs):
                calls.append(args)
                self.assertFalse(kwargs["shell"])
                if args[0]=="fake-ffmpeg":
                    Path(args[-1]).write_bytes(b"RIFF-wav")
                else:
                    transcribed=Path(args[args.index("--transcribe")+1])
                    self.assertEqual(transcribed.suffix,".wav")
                    self.assertNotEqual(transcribed,source)
                    kwargs["stdout"].write(b'{"type":"done","notes":0}\n')
                return type("Result",(),{"returncode":0})()
            with patch.dict(os.environ,env,clear=True),patch("chordpilot_audio.resolve_ffmpeg",return_value="fake-ffmpeg"),patch.object(module.subprocess,"run",side_effect=simulate):
                data=module.run("dettato",source)
            self.assertEqual(len(calls),2)
            self.assertEqual(source.read_bytes(),b"opaque-m4a")
            self.assertEqual(data.strip(),b'{"type":"done","notes":0}')

    def test_windows_cuda_dir_prepended_when_missing_from_path(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            cuda=root/"cuda";cuda.mkdir()
            (cuda/"cublas64_12.dll").write_bytes(b"x")
            (cuda/"cudart64_12.dll").write_bytes(b"x")
            exe=root/"tool.exe";exe.write_bytes(b"x")
            with patch.object(module.os,"name","nt"),patch.dict(os.environ,{"PATH":str(root),"CHORDPILOT_HOTSTEP_CUDA_DIR":str(cuda)},clear=True):
                child=module._child_env(exe)
            self.assertIsNotNone(child)
            self.assertTrue(child["PATH"].startswith(str(cuda.resolve())))
