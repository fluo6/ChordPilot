import importlib.util
import sys
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import numpy as np
from scipy.io import wavfile

path = Path(__file__).resolve().parents[2] / "backend/chordpilot_generate_vocal_pair.py"
sys.path.insert(0, str(path.parent))
spec = importlib.util.spec_from_file_location("vocal_pair", path)
vocal_pair = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vocal_pair)


class OfflineVocalPairTests(unittest.TestCase):
    def test_entire_pair_roundtrips_exact_sample_clock_and_source_unchanged(self):
        with tempfile.TemporaryDirectory() as d:
            base=Path(d)
            for channel_count in (1,2):
                tone=np.linspace(-.3,.3,5000,dtype=np.float32)
                inp=tone if channel_count==1 else np.column_stack((tone,-tone))
                source, out=base/f"input-{channel_count}.wav",base/f"out-{channel_count}"
                wavfile.write(source,44100,inp)
                original=source.read_bytes()
                # Explicit stub for only the inferencer: exercise decode, I/O and exclusivity.
                with patch.object(vocal_pair,"separate_backing",side_effect=lambda x,*_,**kw: (x*.25,"fixture")):
                    manifest=vocal_pair.prepare_pair(source,base/"unused.onnx",out)
                path=out/"stems"
                assert not (out/".partial").exists()
                self.assertEqual(set(p.name for p in path.iterdir()),{"vocals_lead.wav","vocals_backing.wav","manifest.json"})
                self.assertEqual(json.loads((path/"manifest.json").read_text()),manifest)
                self.assertEqual(manifest["source"]["channels"],channel_count)
                sr,l=wavfile.read(path/"vocals_lead.wav")
                sr2,b=wavfile.read(path/"vocals_backing.wav")
                self.assertEqual((sr,sr2),(44100,44100))
                self.assertEqual(l.shape,inp.shape)
                np.testing.assert_allclose(l+b,inp,rtol=0,atol=1e-6)
                self.assertEqual(source.read_bytes(),original)
                with self.assertRaises(FileExistsError):
                    vocal_pair.prepare_pair(source,base/"unused.onnx",out)
                self.assertEqual((path/"manifest.json").read_text(),json.dumps(manifest,indent=2)+"\n")

    def test_invalid_rate_weights_or_second_write_never_publish(self):
        with tempfile.TemporaryDirectory() as d:
            base=Path(d); wav=base/"vocals.wav"; out=base/"out"; model=base/"wrong.onnx"
            audio=np.linspace(-.25,.25,8000,dtype=np.float32);model.write_bytes(b"not the model")
            wavfile.write(wav,48000,audio)
            with self.assertRaisesRegex(ValueError,"44.1"):
                vocal_pair.prepare_pair(wav,model,out)
            self.assertFalse(out.exists())
            wavfile.write(wav,44100,audio)
            with self.assertRaisesRegex(ValueError,"weights"):
                vocal_pair.prepare_pair(wav,model,out)
            self.assertFalse(out.exists())
            original=wav.read_bytes()
            def write_only_lead(path,sr,data):
                if path.name=='vocals_backing.wav': raise OSError('test write failure')
                wavfile.write(path,sr,data)
            with patch.object(vocal_pair,"separate_backing",side_effect=lambda x,*_,**kw: (x*.25,"fixture")),\
                 patch.object(vocal_pair,"write_wave",side_effect=write_only_lead):
                with self.assertRaisesRegex(OSError,'test write failure'):
                    vocal_pair.prepare_pair(wav,model,out)
            self.assertFalse(out.exists())
            self.assertEqual(wav.read_bytes(),original)

    def test_nonfinite_inference_is_not_published(self):
        with tempfile.TemporaryDirectory() as d:
            base=Path(d); source,out=base/'vocals.wav',base/'out'
            wavfile.write(source,44100,np.linspace(-.25,.25,9000,dtype=np.float32))
            with patch.object(vocal_pair,"separate_backing",side_effect=lambda x,*_,**kw: (x*np.nan,"fixture")):
                with self.assertRaisesRegex(ValueError,'finite'):
                    vocal_pair.prepare_pair(source,base/'unused.onnx',out)
            self.assertFalse(out.exists())

    def test_changed_prepared_source_and_interrupted_stage_do_not_publish(self):
        with tempfile.TemporaryDirectory() as d:
            base=Path(d); source,out=base/'vocals.wav',base/'out'
            audio=np.linspace(-.25,.25,8000,dtype=np.float32)
            wavfile.write(source,44100,audio)
            def changed(x,_,**kw):
                # External producer changes the source while analysis is underway.
                wavfile.write(source,44100,-audio)
                return x*.25,"fixture"
            with patch.object(vocal_pair,'separate_backing',side_effect=changed):
                with self.assertRaisesRegex(ValueError,"source changed"):
                    vocal_pair.prepare_pair(source,base/'unused',out)
            self.assertFalse(out.exists())
            latest=source.read_bytes()
            with patch.object(vocal_pair,'separate_backing',side_effect=lambda x,*_,**kw:(x*.25,"fixture")), \
                 patch.object(vocal_pair,'write_wave',side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    vocal_pair.prepare_pair(source,base/'unused',out)
            self.assertFalse(out.exists())
            self.assertEqual(source.read_bytes(),latest)

    def test_truncated_prepared_vocals_rejected_before_separation(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d); source=root/"voice.wav"; out=root/"output"
            wavfile.write(source,44100,np.linspace(-.2,.1,6000,dtype=np.float32))
            source.write_bytes(source.read_bytes()[:-400])
            with patch.object(vocal_pair,"separate_backing",side_effect=lambda x,*_,**kw:(x*.25,"fixture")) as separation:
                with self.assertRaisesRegex(ValueError,"truncated|incomplete"):
                    vocal_pair.prepare_pair(source,root/"unused",out)
                separation.assert_not_called()
            self.assertFalse(out.exists())

    def test_float_data_exceeding_riff_boundary_fails_before_separation(self):
        with tempfile.TemporaryDirectory() as d:
            source = Path(d) / "voice.wav"
            wavfile.write(source, 44100, np.linspace(-.2, .1, 6000, dtype=np.float32))
            cut = bytearray(source.read_bytes()[:-400])
            cut[4:8] = (len(cut) - 8).to_bytes(4, "little")
            source.write_bytes(cut)
            with self.assertRaisesRegex(ValueError, "truncated|incomplete"):
                vocal_pair.read_prepared_source(source)

    def test_source_replaced_after_manifest_write_is_not_published(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d); source=root/"voice.wav"; out=root/"output"
            signal=np.linspace(-.2,.1,5000,dtype=np.float32)
            wavfile.write(source,44100,signal)
            def change_before_publish():
                if (out/".partial"/"manifest.json").exists():
                    wavfile.write(source,44100,-signal)
            with patch.object(vocal_pair,"separate_backing",side_effect=lambda x,*_,**kw:(x*.25,"fixture")):
                with self.assertRaisesRegex(ValueError,"source.*changed"):
                    vocal_pair.prepare_pair(source,root/"unused",out,cancel_check=change_before_publish)
            self.assertFalse(out.exists())
            self.assertTrue(np.array_equal(wavfile.read(source)[1],-signal))

    def test_native_transform_preserves_boundaries_and_stride_impulses(self):
        x=np.zeros((2,vocal_pair.CHUNK),dtype=np.float32)
        for i,v in enumerate((0,1,vocal_pair.TRIM-1,vocal_pair.TRIM,vocal_pair.STRIDE,
                              vocal_pair.CHUNK-2,vocal_pair.CHUNK-1),1):
            x[0,v]=i*.05
            x[1,v]=-i*.04
        transformed=vocal_pair.inverse_stft(vocal_pair.stft(x))
        np.testing.assert_allclose(transformed,x,rtol=0,atol=2e-6)

    def test_local_separation_checks_for_cancel_between_inference_chunks(self):
        calls=[]
        class FakeRuntime:
            def run(self, _names, feeds):
                calls.append(1)
                return [feeds["input"]]
        class RequestedCancel(Exception):
            pass
        def stop_after_one_chunk():
            if calls:
                raise RequestedCancel()
        voice = np.linspace(-.3,.3,vocal_pair.CHUNK+vocal_pair.STRIDE,dtype=np.float32)
        with patch.object(vocal_pair,"verified_model",return_value=(FakeRuntime(),"stub")):
            with self.assertRaises(RequestedCancel):
                vocal_pair.separate_backing(voice,Path("unused"),cancel_check=stop_after_one_chunk)
        self.assertEqual(len(calls),1)
