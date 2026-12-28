"""Opaque score/grid controls; no model weights, protected charts or source audio."""
import copy
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parents[2]/"backend"))
from chordpilot_engines import apply_external_engines, normalize_engine_options, EngineError
from chordpilot_common import normalize_analysis_options
from chordpilot_analysis import analyze

MODEL_ABC='''M:4/4
L:1/8
Q:1/4=120
K:C
% intro
"C"z6 |
% verse
"G"z8 |
'''
# A measured 4-beat opening bar plus a shorter tail conflicts with model's
# 3-beat pickup and regular 4-beat second bar. Both cover 3.5 source seconds.
def baseline():
    return {"duration":3.5,"tempo":110,"tempo_exact":109.5,"time_signature":"4/4","key":"G",
            "beat_times":[0,.5,1,1.5,2,2.5,3],"downbeat_times":[0,2],
            "timing_diagnostics":[{"opaque":"old grid"}],
            "analysis_engine":{"tempo_beats":"Beat This!","rhythm_source":"drums stem","bar_alignment":"measured"},
            "bars":[{"number":1,"start":0,"chord":"N.C.","bass_events":[{"midi":40,"start":1.2,"end":2,"attack_start":1.2,"confidence":.8}]},
                    {"number":2,"start":2,"chord":"N.C.","bass_events":[{"midi":40,"start":2,"end":2.2,"attack_start":1.2,"confidence":.8}]}],
            "lyrics":{"ok":True,"lines":[{"start":1.6,"end":1.8,"text":"opaque cue","confidence":.7}]},
            "drums":{"ok":True,"events":[{"time":1.7,"instrument":"kick","score":.7}]}}
class SheetSageGridTests(unittest.TestCase):
    def overlay(self,chart,options=None,abc=MODEL_ABC):
        with patch("chordpilot_cache.file_fingerprint",return_value={"sha256":"a"*64}),patch("chordpilot_engines._runner",return_value=Path("/configured")),patch("chordpilot_engines.run_local_engine",return_value=abc):
            return apply_external_engines(chart,"opaque.wav",{"chord_engine":"sheetsage2-refined",**(options or {})})

    def test_strict_options_default_omitted(self):
        self.assertEqual(normalize_engine_options({"sheetsage_grid":"measured"}),{})
        self.assertEqual(normalize_analysis_options({"sheetsage_grid":"measured"}),normalize_analysis_options())
        for invalid in ("auto","MODEL","../../x",{},None):
            with self.assertRaises(EngineError):normalize_engine_options({"sheetsage_grid":invalid,"chord_engine":"sheetsage2-refined"})
        for engine in ("classic","chordmini","chordformer"):
            with self.assertRaises(EngineError):normalize_engine_options({"sheetsage_grid":"model","chord_engine":engine})
        for timing in ({"beat_offset":.1},{"bar_phase":1}):
            with self.assertRaises(EngineError):normalize_engine_options({"sheetsage_grid":"model","chord_engine":"sheetsage2-refined",**timing})
        self.assertEqual(normalize_engine_options({"sheetsage_grid":"model","chord_engine":"sheetsage2-refined"}),
                         {"chord_engine":"sheetsage2-refined","sheetsage_grid":"model"})

    def test_measured_full_opening_three_four_keeps_real_meter_change(self):
        # A literal full 3/4 followed by 4/4 is ambiguous without source
        # downbeats. Here the exact supplied downbeat at time zero verifies
        # the first complete measure, not a pickup.
        from chordpilot_engines import parse_sheetsage_abc
        abc = 'M:3/4\nL:1/8\nQ:1/4=120\nK:C\n"C"z6 | [M:4/4] "G"z8 |'
        beats = [0,.5,1.,1.5,2.,2.5,3.]
        downbeats = [0,1.5]
        parsed = parse_sheetsage_abc(abc,beat_times=beats,downbeat_times=downbeats,duration=3.5)
        self.assertEqual(parsed["time_signature"],"3/4")
        self.assertEqual([b["time_signature"] for b in parsed["bars"]],["3/4","4/4"])
        self.assertNotIn("pickup_beats",parsed["bars"][0])
        self.assertEqual(parsed["downbeat_times"],downbeats)
        chart = {"duration":3.5,"tempo":120,"time_signature":"3/4","beat_times":beats,
                 "downbeat_times":downbeats,"bars":[{"number":1,"start":0,"chord":"N.C.","time_signature":"3/4"},
                                                    {"number":2,"start":1.5,"chord":"N.C.","time_signature":"4/4"}]}
        before = copy.deepcopy(chart)
        result = self.overlay(chart,abc=abc)
        self.assertEqual(chart,before)
        self.assertEqual([b["start"] for b in result["bars"]],downbeats)
        self.assertEqual([b["time_signature"] for b in result["bars"]],["3/4","4/4"])
        self.assertNotIn("pickup_beats",result["bars"][0])
        # Absent opening downbeat remains a qualified pickup, and no-source
        # estimated model keeps the formerly documented pickup interpretation.
        for timing in ({},{"beat_times":beats,"downbeat_times":[1.5],"duration":3.5}):
            pickup = parse_sheetsage_abc(abc,**timing)
            self.assertEqual(pickup["time_signature"],"4/4")
            self.assertEqual(pickup["bars"][0]["pickup_beats"],3)
        with self.assertRaises(EngineError):
            parse_sheetsage_abc(abc,beat_times=beats,downbeat_times=[0,2],duration=3.5)
        with self.assertRaises(EngineError):
            parse_sheetsage_abc(abc.replace("M:3/4","M:4/4",1),
                beat_times=beats,downbeat_times=downbeats,duration=3.5)

    def test_measured_full_opening_with_uneven_pulses_and_terminal_sentinel(self):
        from chordpilot_engines import parse_sheetsage_abc
        abc = ('M:3/4\nL:1/8\nQ:1/4=120\nK:C\n'
               '"C"z6 | [M:4/4] "G"z8 | [M:6/8] "Dm"z6 |')
        beats = [.02,.54,1.02,1.51,2.04,2.53,3.01,3.55,3.96,4.42,4.85]
        parsed = parse_sheetsage_abc(abc,beat_times=beats,
            downbeat_times=[.02,1.51,3.55,4.85],duration=4.85)
        self.assertEqual([b["time_signature"] for b in parsed["bars"]],["3/4","4/4","6/8"])
        self.assertEqual(parsed["downbeat_times"],[.02,1.51,3.55])
        self.assertNotIn("pickup_beats",parsed["bars"][0])
        # Incomplete first measure and a claimed opening downbeat are not
        # a complete 3/4 measure and must not be silently relabeled.
        with self.assertRaises(EngineError):
            parse_sheetsage_abc(abc.replace('"C"z6','"C"z4',1),
                beat_times=beats,downbeat_times=[.02,1.51,3.55,4.85],duration=4.85)

    def test_default_measured_mismatch_still_rejected(self):
        with self.assertRaises(EngineError):self.overlay(baseline())
        with self.assertRaises(EngineError):self.overlay(baseline(),{"sheetsage_grid":"measured"})

    def test_opt_in_model_clock_keeps_source_time_notes_cues_and_key(self):
        chart=baseline();before=copy.deepcopy(chart)
        result=self.overlay(chart,{"sheetsage_grid":"model","known_key":"G"})
        self.assertEqual(chart,before)
        self.assertEqual([bar["start"] for bar in result["bars"]],[0,1.5])
        self.assertEqual(result["bars"][0]["pickup_beats"],3)
        self.assertEqual(result["downbeat_times"],[1.5])
        self.assertEqual(result["tempo"],120)
        self.assertEqual(result["duration"],3.5)
        self.assertEqual(result["key"],"G")
        self.assertEqual(result["estimated_key"],"C")
        self.assertEqual(result["analysis_engine"]["rhythm_engine"],"sheetsage2 estimated clock")
        self.assertEqual(result["analysis_engine"]["sheetsage_grid"],"model")
        self.assertNotEqual(result["analysis_engine"]["tempo_beats"],"Beat This!")
        self.assertEqual(result["timing_diagnostics"],[])
        self.assertEqual(result["drums"],chart["drums"])
        self.assertEqual(result["bars"][1]["lyrics"],"opaque cue")
        self.assertEqual(result["lyrics"],chart["lyrics"])
        fragments=[event for bar in result["bars"] for event in bar["bass_events"]]
        self.assertEqual([(n["start"],n["end"],n["attack_start"]) for n in fragments],[(1.2,1.5,1.2),(1.5,2,1.2),(2,2.2,1.2)])
        self.assertAlmostEqual(sum(n["end"]-n["start"] for n in fragments),1.0)

    def test_unsafe_bass_omitted_explicitly(self):
        chart=baseline();chart["bars"][0]["bass_events"][0].pop("attack_start")
        result=self.overlay(chart,{"sheetsage_grid":"model"})
        self.assertTrue(all("bass_events" not in bar for bar in result["bars"]))
        self.assertIn("omitted",result["analysis_engine"]["bass_engine"])

    def test_manual_review_grid_not_replaced(self):
        for change in (
            lambda chart:chart["bars"][0].update(lyrics_source="manual",lyrics="opaque"),
            lambda chart:chart["bars"][0].update(transcription_review={"bass":{"events":[]}}),
            lambda chart:chart.update(structure={"manual_segments":[{"start":0,"end":3.5}]}),
            lambda chart:chart["bars"][0].update(manual=True),
            lambda chart:chart["bars"][0].update(lyrics="legacy opaque cue"),
            lambda chart:chart["bars"][0].update(chord_events=[{"manual":True}]),
            lambda chart:chart["bars"][0].update(chord_events=[{"evidence_stale":True}])):
            chart=baseline();change(chart)
            with self.assertRaises(EngineError):self.overlay(chart,{"sheetsage_grid":"model"})

    def test_stale_lyric_reference_not_remapped_as_current(self):
        chart=baseline();chart["lyrics"]["stale"]=True
        result=self.overlay(chart,{"sheetsage_grid":"model"})
        self.assertEqual(result["lyrics"],chart["lyrics"])
        self.assertTrue(all(not b.get("lyrics") for b in result["bars"]))

    def test_model_duration_fit_refuses_stretch_or_far_mismatch(self):
        chart=baseline();chart["duration"]=5.
        with self.assertRaises(EngineError):self.overlay(chart,{"sheetsage_grid":"model"})
        chart=baseline();chart["duration"]=3.7
        result=self.overlay(chart,{"sheetsage_grid":"model"})
        self.assertEqual(result["bars"][1]["start"],1.5)
        self.assertEqual(result["bars"][1]["chord_events"][-1]["start"],3.5)
        self.assertEqual(result["bars"][1]["chord_events"][-1]["chord"],"N.C.")
        # Long-song integer-BPM rounding (~0.5 BPM) plus a beat of fade-out tail
        # is accepted without stretching, while truncating the final bar fails.
        long_abc="M:4/4\nL:1/4\nQ:1/4=66\nK:A\n"+"\"A\"z4|"*83+"\n"
        long_nominal=83*4*60/66
        long_chart=baseline();long_chart.update(duration=round(long_nominal+1.53,3),beat_times=[],downbeat_times=[],
                                                bars=[{"number":1,"start":0,"chord":"N.C."}])
        long_result=self.overlay(long_chart,{"sheetsage_grid":"model"},abc=long_abc)
        self.assertEqual(len(long_result["bars"]),83)
        self.assertEqual(long_result["bars"][-1]["chord_events"][-1]["chord"],"N.C.")
        too_short=copy.deepcopy(long_chart);too_short["duration"]=round(82*4*60/66-0.1,3)
        with self.assertRaises(EngineError):self.overlay(too_short,{"sheetsage_grid":"model"},abc=long_abc)

    def test_preflight_accepts_model_option_as_setting_not_runner(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/"recording.wav";path.write_bytes(b"opaque")
            raw=baseline();raw.update(duration=3.5,tempo=110,tempo_exact=109.5)
            runner=Path(folder)/"runner.py";runner.write_text("print("+repr(MODEL_ABC)+")")
            import os
            env={"CHORDPILOT_SHEETSAGE2_REFINED_RUNNER":str(runner),"CHORDPILOT_CACHE_DIR":folder}
            with patch.dict(os.environ,env),patch("chordpilot_analysis.estimate_builtin",return_value=raw),patch("chordpilot_analysis.waveform_peaks",return_value=[]):
                result=analyze(str(path),"fast",{"chord_engine":"sheetsage2-refined","sheetsage_grid":"model"})
                self.assertEqual(len(result["bars"]),2)
                self.assertEqual(result["bars"][1]["start"],1.5)


class SheetSageClockNoticeTests(unittest.TestCase):
    overlay=SheetSageGridTests.overlay
    # Isolate score end versus audio end. No protected musical material.
    def test_terminal_clock_receipt(self):
        for duration in (3.3,3.5,3.7):
            chart=baseline();chart["duration"]=duration
            result=self.overlay(chart,{"sheetsage_grid":"model"})
            self.assertEqual(result["analysis_engine"]["sheetsage_clock"],
                             {"model_end":3.5,"recording_end":duration})
        for tempo,bars,before,duration,expected in ((103,108,0,252.253,0.603),(66,83,1,300.617,1.526)):
            # Replicate only reported nominal durations with opaque rests,
            # not a real song's melody, harmony or meter sequence.
            abc=f'M:4/4\nL:1/4\nQ:1/4={tempo}\nK:C\n'
            abc+=('z1|'+'z4|'*(bars-1)) if before else 'z4|'*bars
            long_chart={"duration":duration,"bars":[{"start":0,"number":1,"chord":"N.C."}]}
            result=self.overlay(long_chart,{"sheetsage_grid":"model"},abc=abc)
            receipt=result["analysis_engine"]["sheetsage_clock"]
            self.assertAlmostEqual(receipt["recording_end"]-receipt["model_end"],expected,places=3)
        # The measured grid is not an estimate and must not acquire a receipt.
        chart=baseline();chart["beat_times"]=[0,.5,1,1.5,2,2.5,3]
        chart["downbeat_times"]=[1.5];chart["bars"][1]["start"]=1.5
        result=self.overlay(chart)
        self.assertNotIn("sheetsage_clock",result["analysis_engine"])

if __name__=="__main__":unittest.main()
