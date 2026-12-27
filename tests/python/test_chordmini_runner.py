import importlib.util
import unittest
from pathlib import Path

FILE = Path(__file__).resolve().parents[2] / "scripts" / "experimental" / "chordmini-runner.py"
def load():
    spec = importlib.util.spec_from_file_location("chordmini_runner", FILE)
    mod = importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)
    return mod

class RunnerClockTests(unittest.TestCase):
    def test_frames_coalesce_without_out_of_source_edges(self):
        runner=load()
        source = ["C:min","C:min","X","G:7","G:7"]
        rows=runner.segments_from_frames(source, .4)
        self.assertEqual([x["chord"] for x in rows],["Cm","N.C.","G7"])
        self.assertEqual(rows[0]["start"],0)
        self.assertEqual(rows[-1]["end"],.4)
        self.assertTrue(all(a["end"]==b["start"] for a,b in zip(rows,rows[1:])))
        self.assertTrue(all(x["end"]>x["start"] for x in rows))

    def test_explicitly_disable_platform_telemetry_before_local_model_session(self):
        events=[]
        class Ort:
            @staticmethod
            def disable_telemetry_events():
                events.append("disabled")
            class SessionOptions:
                pass
            @staticmethod
            def InferenceSession(path, *, sess_options, providers):
                events.append("session")
                return (path,sess_options.intra_op_num_threads,sess_options.inter_op_num_threads,providers)
        result=load()._cpu_session(Ort,Path("opaque.onnx"))
        self.assertEqual(events,["disabled","session"])
        self.assertEqual(result,("opaque.onnx",3,1,["CPUExecutionProvider"]))

if __name__=="__main__": unittest.main()
