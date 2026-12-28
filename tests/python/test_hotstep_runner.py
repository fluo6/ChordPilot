"""Command-contract fixtures for local HOT-Step-CPP wrappers; no models run."""
import importlib.util
import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch

PATH=Path(__file__).resolve().parents[2]/"scripts/experimental/hotstep-runner.py"
spec=importlib.util.spec_from_file_location("hotstep_runner",PATH)
module=importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class HotstepRunnerTests(unittest.TestCase):
    def run_contract(self,engine,dettato_batch=None,sheetsage_fast=None):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder).resolve()
            source=root/"source & opaque.wav";source.write_bytes(b"opaque")
            exe=root/"tool.exe";exe.write_bytes(b"opaque");exe.chmod(0o755)
            models=root/"models";models.mkdir()
            env={"CHORDPILOT_HOTSTEP_ACE_TRAIN":str(exe),"CHORDPILOT_HOTSTEP_ACE_MIDI":str(exe),
                 "CHORDPILOT_HOTSTEP_ACE_CAPTION":str(exe),"CHORDPILOT_HOTSTEP_SHEETSAGE_MODELS":str(models),
                 "CHORDPILOT_HOTSTEP_DETTATO_MODELS":str(models),"CHORDPILOT_HOTSTEP_MOSS_MODELS":str(models)}
            if dettato_batch is not None:
                env["CHORDPILOT_HOTSTEP_DETTATO_BATCH"]=dettato_batch
            if sheetsage_fast is not None:
                env["CHORDPILOT_HOTSTEP_SHEETSAGE_FAST"]=sheetsage_fast
            (models/"moss-lm-q8_0.gguf").write_bytes(b"opaque")
            before=source.read_bytes()
            calls=[]
            def simulate(args,**kwargs):
                calls.append(args)
                self.assertFalse(kwargs["shell"])
                self.assertEqual(args[0],str(exe))
                if engine=="sheetsage2-refined":
                    self.assertNotIn("--dettato-batch",args)
                    self.assertEqual(args[1],"yue2-sheet")
                    self.assertIn("--refined",args)
                    self.assertNotIn("--melody-only",args)
                    self.assertNotIn("--key-mode",args)
                    if sheetsage_fast=="1":
                        self.assertIn("--fast",args)
                    else:
                        self.assertNotIn("--fast",args)
                    manifest=Path(args[args.index("--manifest")+1])
                    data=json.loads(manifest.read_text(encoding="utf8"))
                    self.assertEqual(data,{"sources":[{"name":"input","source":str(source)}]})
                    data["sources"][0]["abc"]="opaque abc"
                    manifest.write_text(json.dumps(data),encoding="utf8")
                elif engine=="dettato":
                    self.assertNotIn("--fast",args)
                    self.assertEqual(args[args.index("--transcribe")+1],str(source))
                    self.assertIn("--jsonl",args)
                    if dettato_batch:
                        self.assertEqual(args[args.index("--dettato-batch")+1],dettato_batch)
                    else:
                        self.assertNotIn("--dettato-batch",args)
                    kwargs["stdout"].write(b'{"type":"done","notes":0}\n')
                    Path(args[args.index("--out")+1]).write_bytes(b"opaque artifact")
                else:
                    self.assertNotIn("--dettato-batch",args)
                    self.assertNotIn("--fast",args)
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

    def test_dettato_optin_low_memory_batch(self):
        for batch in ("1","8"):
            with self.subTest(batch=batch):self.run_contract("dettato",batch)

    def test_dettato_rejects_invalid_batch_before_native_spawn(self):
        for batch in (""," ","0","9","01","-1","1;echo"," 1","true","False","1.0","1/2","１"):
            with self.subTest(batch=batch),self.assertRaisesRegex(module.RunnerError,"DETTATO_BATCH"):
                self.run_contract("dettato",batch)

    def test_moss_contract(self):self.run_contract("moss-music-8b")

    def test_invalid_dettato_batch_skips_audio_decode(self):
        with tempfile.TemporaryDirectory() as folder:
            source=Path(folder)/"recording.m4a"
            source.write_bytes(b"opaque")
            with patch.dict(os.environ,{"CHORDPILOT_HOTSTEP_DETTATO_BATCH":"0"},clear=True), \
                 patch.object(module,"_prepare_audio",side_effect=AssertionError("unexpected decode")):
                with self.assertRaisesRegex(module.RunnerError,"DETTATO_BATCH"):
                    module.run("dettato",source)

    def test_dettato_batch_does_not_propagate_to_other_engines(self):
        for engine in ("sheetsage2-refined","moss-music-8b"):
            with self.subTest(engine=engine):self.run_contract(engine,"invalid")

    def test_sheetsage_optin_fast_mode(self):
        for value in ("0","1"):
            with self.subTest(fast=value):self.run_contract("sheetsage2-refined",sheetsage_fast=value)

    def test_sheetsage_rejects_invalid_fast_before_audio_decode(self):
        for value in (""," ","true","yes","2","01","--fast"):
            with self.subTest(fast=value),self.assertRaisesRegex(module.RunnerError,"SHEETSAGE_FAST"):
                with tempfile.TemporaryDirectory() as folder:
                    source=Path(folder)/"recording.m4a";source.write_bytes(b"opaque")
                    with patch.dict(os.environ,{"CHORDPILOT_HOTSTEP_SHEETSAGE_FAST":value},clear=True), \
                         patch.object(module,"_prepare_audio",side_effect=AssertionError("unexpected decode")):
                        module.run("sheetsage2-refined",source)

    def test_sheetsage_fast_does_not_propagate_to_other_engines(self):
        for engine in ("dettato","moss-music-8b"):
            with self.subTest(engine=engine):self.run_contract(engine,sheetsage_fast="invalid")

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
            with patch.object(sys,"path",[str(PATH.parents[2]/"backend"),*sys.path]),patch.dict(os.environ,env,clear=True),patch("chordpilot_audio.resolve_ffmpeg",return_value="fake-ffmpeg"),patch.object(module.subprocess,"run",side_effect=simulate):
                data=module.run("dettato",source)
            self.assertEqual(len(calls),2)
            self.assertEqual(source.read_bytes(),b"opaque-m4a")
            self.assertEqual(data.strip(),b'{"type":"done","notes":0}')

    def test_iso_media_aliases_are_staged_for_native_wav_mp3_only_decoder(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            def convert(args, **kwargs):
                Path(args[-1]).write_bytes(b"RIFF"+bytes(4)+b"WAVE"+bytes(32))
                return type("OK",(),{"returncode":0})()
            for name in ("source.m4a","音 色.wav","音 色.mp3"):
                with self.subTest(name=name):
                    src=root/name; original=b"\x00\x00\x00\x18ftypM4A "+bytes(16); src.write_bytes(original)
                    with patch.object(sys,"path",[str(PATH.parents[2]/"backend"),*sys.path]), patch("chordpilot_audio.resolve_ffmpeg",return_value="host-ffmpeg"), patch.object(module.subprocess,"run",side_effect=convert):
                        prepared=module._prepare_audio(src,root)
                    self.assertNotEqual(prepared,src)
                    self.assertEqual(prepared.read_bytes()[:4],b"RIFF")
                    self.assertEqual(src.read_bytes(),original)

    def test_windows_cuda_dir_prepended_when_missing_from_path(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            cuda=root/"cuda";cuda.mkdir()
            (cuda/"cublas64_12.dll").write_bytes(b"x")
            (cuda/"cudart64_12.dll").write_bytes(b"x")
            exe=root/"tool.exe";exe.write_bytes(b"x")
            # Exercise Windows PATH handling without changing the process-wide
            # os.name (which would make pathlib construct WindowsPath on Linux).
            windows = SimpleNamespace(name="nt", pathsep=";", environ={
                "PATH":str(root), "CHORDPILOT_HOTSTEP_CUDA_DIR":str(cuda)})
            with patch.object(module, "os", windows):
                child = module._child_env(exe)
                self.assertEqual(child["PATH"], f"{cuda.resolve()};{root}")
                windows.environ = child
                self.assertIsNone(module._child_env(exe))
