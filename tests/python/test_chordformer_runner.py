import importlib.util
import unittest
from pathlib import Path

FILE = Path(__file__).resolve().parents[2] / "scripts" / "experimental" / "chordformer-runner.py"
def load():
    spec = importlib.util.spec_from_file_location("chordformer_runner", FILE)
    mod = importlib.util.module_from_spec(spec);spec.loader.exec_module(mod)
    return mod

class ChordFormerLabTests(unittest.TestCase):
    def test_submission_degree_basses_and_sus4(self):
        r=load()
        rows=r.lab_segments("0.0 1.0 C:maj/3\n1.0 2.0 C:min/b3\n2.0 3.0 C:sus4(b7)\n3.0 4.01 G:maj9/2\n",4)
        self.assertEqual([x["chord"] for x in rows],["C/E","Cm/Eb","C7sus4","Gmaj9/A"])
        self.assertEqual(rows[-1]["end"],4)
        with self.assertRaises(ValueError):r.lab_segments("0 2 C:maj\n1 3 D:min",4)
        with self.assertRaises(ValueError):r.lab_segments("0 9 C:maj",4)
        with self.assertRaises(ValueError):r.lab_segments("0 1 C:unknown",4)
    def test_unknown_is_no_estimate_not_hallucinated_quality(self):
        r=load()
        self.assertEqual(r.lab_segments("0 1 X\n1 2 N\n",2)[0]["chord"],"N.C.")

    def test_extended_harte_qualities_map_to_supported_chords(self):
        r=load()
        expected={
            "C:maj(9)":"Cadd9","C:min(9)":"Cmadd9","C:maj6(9)":"C6/9","C:min6(9)":"Cm6/9",
            "G:sus4(b7,9)":"G9sus4","C:maj(6)":"C6","A:min(6)":"Am6",
        }
        for raw,want in expected.items():
            self.assertEqual(r.from_harte(raw),want,raw)

    def test_actual_full_dictionary_thirteenth_with_ninth_and_no_eleventh(self):
        r=load()
        rows=r.lab_segments("0 1 C:9(13)/b7\n1 2 F#:maj9(13)/3\n2 3 Bb:maj9(13)/5\n",3)
        self.assertEqual([x["chord"] for x in rows],["C13/Bb","F#maj13/Bb","Bbmaj13/F"])
        for symbol in ("C:9(13,b9)","C:maj9(b13)","C:min9(13)","C:9(11,13)","C:maj9(11,13)","C:9(13,#11)"):
            with self.assertRaises(ValueError):r.from_harte(symbol)

if __name__=="__main__": unittest.main()
