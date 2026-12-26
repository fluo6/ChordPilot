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

if __name__=="__main__": unittest.main()
