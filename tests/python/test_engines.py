"""Opaque parser fixtures, no real model weights, audio or private charts."""
import pathlib,sys,unittest,json,os,tempfile
from unittest.mock import patch
sys.path.insert(0,str(pathlib.Path(__file__).resolve().parents[2]/"backend"))
from chordpilot_engines import (normalize_engine_options,normalize_chord,parse_sheetsage_abc,
    parse_dettato_jsonl,parse_chord_segments,run_local_engine,apply_external_engines)

class EngineTests(unittest.TestCase):
    def test_allowlist(self):
        self.assertEqual(normalize_engine_options({}),{})
        self.assertEqual(normalize_engine_options({"chord_engine":"classic","notes_engine":"dettato"}),{"notes_engine":"dettato"})
        for value in ("../../bin",["dettato"],"whisper --args",None):
            with self.assertRaises(ValueError): normalize_engine_options({"notes_engine":value})

    def test_chords(self):
        for raw, expected in [("Bbbmaj9","Amaj9"),("Gmaj7/A","Gmaj7/A"),("Dm7(9)","Dm9"),("C7(13)","C13"),("Dm(maj7)","Dmmaj7"),("F#7(b9)","F#7b9"),("N","N.C.")]:
            self.assertEqual(normalize_chord(raw),expected)
        for raw in ("hello","Cxyz","C/../../","D7(999)"):
            with self.assertRaises(ValueError):normalize_chord(raw)

    def test_exact_ninth_with_added_thirteenth_alias(self):
        from chordpilot_common import CHORD_QUALITIES
        for source,target in (("9","13"),("maj9","maj13")):
            self.assertEqual(CHORD_QUALITIES[target]["intervals"],CHORD_QUALITIES[source]["intervals"]+[21])
            for root in ("C","C#","D","Eb","E","F","F#","G","Ab","A","Bb","B"):
                with self.subTest(root=root,suffix=source):
                    self.assertEqual(normalize_chord(root+source+"(13)/G"),root+target+"/G")
        with self.assertRaises(ValueError):normalize_chord("C9(13,b9)")

    def test_abc_pickup_rest_syncopation_and_clock(self):
        abc='''X:1
M:4/4
L:1/8
Q:1/4=120
K:C
V:1 name="Vocal"
% intro
"Gmaj7/A"z6 | "Dm7(9)"C3 "Bbbmaj9"D5 |
% verse
Z2 |
'''
        # 3 beats pickup and three 4/4 measures. Actual beat clock not perfectly even.
        beats=[0,.45,.98,1.5,2.02,2.53,3.04,3.57,4.08,4.58,5.08,5.59,6.1,6.59,7.1]
        chart=parse_sheetsage_abc(abc.encode("utf-16"),beat_times=beats,downbeat_times=[1.5,3.57,5.59],duration=7.61)
        self.assertEqual([x["start"] for x in chart["bars"]],[0,1.5,3.57,5.59])
        self.assertEqual(chart["bars"][0]["pickup_beats"],3)
        self.assertAlmostEqual(chart["bars"][1]["chord_events"][1]["start"],2.275)
        self.assertEqual(chart["bars"][2]["section"],"verse")
        self.assertEqual(chart["bars"][2]["chord"],"N.C.")
        self.assertEqual(len(chart["melody"]["events"]),2)

    def test_invalid_alignment(self):
        abc='M:4/4\nL:1/8\nQ:1/4=120\nK:C\n"C"z8 | "D"z8 |'
        with self.assertRaises(ValueError):
            parse_sheetsage_abc(abc,beat_times=[0,0.5,1,1.5],downbeat_times=[0],duration=2)

    def test_dettato(self):
        rows=[{"type":"progress","completed":1}, {"type":"provisional","pitch":99,"time":0,"end":1,"velocity":90},
          {"type":"note_start","instrument":"electric_bass","pitch":35,"time":0.5,"velocity":76},
          {"type":"note_start","instrument":"voice","pitch":61,"time":0.7,"velocity":85},
          {"type":"note_start","instrument":"drums","pitch":38,"time":1,"velocity":47},
          {"type":"note_end","instrument":"drums","pitch":38,"time":1.1},
          {"type":"note_end","instrument":"voice","pitch":61,"time":1.3},
          {"type":"note_end","instrument":"electric_bass","pitch":35,"time":1.5},
          {"type":"done"}]
        result=parse_dettato_jsonl("\n".join(map(json.dumps,rows)).encode("utf-16"),bars=[{"start":0},{"start":1}],duration=2)
        self.assertEqual([x["bass_events"][0]["attack_start"] for x in result["bars"]],[.5,.5])
        self.assertEqual(result["bars"][1]["bass_events"][0]["start"],1)
        self.assertEqual(result["drums"]["events"][0]["velocity"],47)
        self.assertEqual(result["melody"]["events"][0]["midi"],61)
        self.assertNotIn("provisional",str(result))

    def test_dettato_upstream_index_pairs(self):
        rows=[{"type":"note_start","index":17,"instrument":"voice","pitch":61,"time":0.2,"velocity":84},
              {"type":"note_start","index":18,"instrument":"electric_bass","pitch":61,"time":0.3,"velocity":50},
              {"type":"note_end","index":18,"time":0.6},
              {"type":"note_end","index":17,"time":0.8},
              {"type":"done","notes":2,"midi_bytes":100}]
        parsed=parse_dettato_jsonl("\n".join(map(json.dumps,rows)),bars=[{"start":0}],duration=1)
        self.assertEqual(parsed["melody"]["events"][0]["end"],.8)
        self.assertEqual(parsed["bars"][0]["bass_events"][0]["end"],.6)
        rows[-1]["notes"]=3
        with self.assertRaises(ValueError):parse_dettato_jsonl("\n".join(map(json.dumps,rows)),bars=[{"start":0}],duration=1)

    def test_local_runner_no_request_command_or_private_error(self):
        with tempfile.TemporaryDirectory() as folder:
            path=pathlib.Path(folder)
            runner=path/"runner.py"; source=path/"source & space.wav"
            runner.write_text('import pathlib,sys; assert len(sys.argv)==2; assert pathlib.Path(sys.argv[1]).read_bytes()==b"opaque";print("opaque result")')
            source.write_bytes(b"opaque")
            with patch.dict(os.environ,{"CHORDPILOT_DETTATO_RUNNER":str(runner)}):
                self.assertEqual(run_local_engine("dettato",source).strip(),b"opaque result")
            runner.write_text('raise RuntimeError("private-path-not-returned")')
            with patch.dict(os.environ,{"CHORDPILOT_DETTATO_RUNNER":str(runner)}):
                with self.assertRaisesRegex(ValueError,r"^Optional engine: dettato runner failed"):
                    run_local_engine("dettato",source)

    def test_runner_timeout_never_leaves_an_owned_nested_worker_running(self):
        import subprocess,time
        with tempfile.TemporaryDirectory() as d:
            root=pathlib.Path(d);source=root/"source.wav";source.write_bytes(b"opaque")
            runner=root/"runner.py";marker=root/"nested";unrelated=root/"independent"
            runner.write_text("""import pathlib,subprocess,sys,time
p=pathlib.Path(sys.argv[1]).with_name('nested')
subprocess.Popen([sys.executable,'-c','import pathlib,sys,time,signal; signal.signal(signal.SIGTERM,signal.SIG_IGN); p=pathlib.Path(sys.argv[1]); p.with_suffix(".started").write_text("ready"); time.sleep(2); p.write_text("late")',str(p)])
time.sleep(4)
""")
            # A separate owned-by-test process is a negative control, not part
            # of the runner tree. Timeout must never kill its siblings.
            with subprocess.Popen([sys.executable,"-c","import pathlib,sys,time; time.sleep(1.3);pathlib.Path(sys.argv[1]).write_text('ok')",str(unrelated)]) as control:
                with patch.dict(os.environ,{"CHORDPILOT_DETTATO_RUNNER":str(runner)}):
                    with self.assertRaisesRegex(ValueError,r"^Optional engine: dettato runner timed out"):
                        run_local_engine("dettato",source,timeout=.9)
                self.assertTrue(marker.with_suffix(".started").exists(),"actual nested worker started before timeout")
                if os.name=="nt" or (sys.platform.startswith("linux") and hasattr(os,"pidfd_open")):
                    time.sleep(1.4)
                    self.assertFalse(marker.exists(),"a timed-out optional runner must not keep a nested worker alive")
                self.assertEqual(control.wait(timeout=3),0)
                self.assertEqual(unrelated.read_text(),"ok")


    def test_dettato_reject_incomplete_and_bad_velocity(self):
        for rows in ([{"type":"note_start","instrument":"voice","pitch":61,"time":0,"velocity":85}],
                     [{"type":"note_start","instrument":"voice","pitch":61,"time":0,"velocity":128},{"type":"done"}]):
            with self.assertRaises(ValueError):parse_dettato_jsonl("\n".join(map(json.dumps,rows)),bars=[{"start":0}],duration=2)

    def test_timed_segments(self):
        result=parse_chord_segments('[{"start":0.5,"end":1.5,"chord":"Cmaj7"}]',bars=[{"start":0},{"start":1}],duration=2)
        self.assertEqual([e["chord"] for e in result[0]["chord_events"]],["N.C.","Cmaj7"])
        self.assertEqual([e["chord"] for e in result[1]["chord_events"]],["Cmaj7","N.C."])

    def test_overlay_preserves_grid_and_selects_independent_slots(self):
        import copy
        from chordpilot_engines import apply_external_engines
        baseline={"duration":2,"bars":[{"number":1,"start":0,"chord":"N.C.","section":"before","lyrics":"opaque old","lyrics_source":"manual"},
                           {"number":2,"start":1,"chord":"N.C.","evidence":{"old":True}}],
                  "beat_times":[0,.5,1,1.5],"downbeat_times":[0,1],"analysis_engine":{"tempo_beats":"beat tracker"},
                  "drums":{"ok":True,"events":[{"time":.1,"instrument":"kick"}]}}
        old=copy.deepcopy(baseline)
        rows=[{"type":"note_start","index":0,"instrument":"electric_bass","pitch":35,"time":.8,"velocity":70},
              {"type":"note_end","index":0,"time":1.2},
              {"type":"note_start","index":1,"instrument":"drums","pitch":38,"time":1.3,"velocity":63},
              {"type":"note_end","index":1,"time":1.4},{"type":"done","notes":2}]
        with patch("chordpilot_cache.file_fingerprint",return_value={"sha256":"a"*64}),patch("chordpilot_engines._runner",return_value=pathlib.Path("/configured")),patch("chordpilot_engines.run_local_engine",side_effect=lambda name,path: (
            b'[{"start":0,"end":2,"chord":"Gmaj7/A"}]' if name=="chordmini" else "\n".join(map(json.dumps,rows)).encode())) as run:
            chart=apply_external_engines(baseline,"opaque.wav",{"chord_engine":"chordmini","notes_engine":"dettato","drum_engine":"dettato"})
        self.assertEqual(run.call_count,2)
        self.assertEqual(baseline,old)
        self.assertEqual(chart["beat_times"],baseline["beat_times"])
        self.assertEqual(chart["bars"][0]["lyrics"],"opaque old")
        self.assertEqual(chart["bars"][1]["bass_events"][0]["attack_start"],.8)
        self.assertEqual(chart["drums"]["events"][0]["velocity"],63)
        self.assertEqual(chart["drums"]["source_content_sha256"],"a"*64)
        self.assertEqual(chart["melody"]["source"],"full mix")
        self.assertEqual(chart["bass_transcription"]["source_content_sha256"],"a"*64)
        self.assertEqual(chart["analysis_engine"]["bass_engine"],"dettato")
        self.assertEqual(chart["analysis_engine"]["chord_engine"],"chordmini")
        self.assertNotIn("evidence",chart["bars"][1])
        self.assertIs(apply_external_engines(baseline,"missing",{}),baseline)

    def test_abc_two_voices_sections_and_pickup_meter(self):
        abc="""X:1
M:3/4
L:1/8
Q:1/4=120
K:G
V:1 name="Vocal"
V:2 name="Ins"
% intro
[V:1]"G"F6 | [M:4/4] "D"z8 |
[V:2][M:3/4]z6 | [M:4/4] C8 |
"""
        parsed=parse_sheetsage_abc(abc)
        self.assertEqual(parsed["time_signature"],"4/4")
        self.assertEqual(parsed["bars"][0]["pickup_beats"],3)
        self.assertEqual(parsed["melody"]["events"][0]["midi"],66)
        self.assertEqual(len(parsed["tracks"]),2)
        self.assertEqual(len(parsed["beat_times"]),7)

    def test_sheet_structure_estimates_and_grid_mismatch(self):
        abc="""M:2/4
L:1/8
Q:1/4=120
K:C
% intro
"C"z4 |
% chorus
"D"z4 |
"""
        chart={"duration":2,"bars":[{"start":0},{"start":1}],"beat_times":[0,.5,1,1.5],
               "downbeat_times":[0,1],"structure":{"analysis":{"source_hash":"a"*64},"manual_segments":None}}
        with patch("chordpilot_cache.file_fingerprint",return_value={"sha256":"a"*64}),patch("chordpilot_engines._runner",return_value=pathlib.Path("/configured")),patch("chordpilot_engines.run_local_engine",return_value=abc):
            result=apply_external_engines(chart,"opaque.wav",{"chord_engine":"sheetsage2-refined"})
            self.assertEqual(result["structure"]["analysis"]["engine"],"sheetsage2-refined")
            self.assertIsNone(result["structure"]["manual_segments"])
            self.assertEqual(result["structure"]["analysis"]["segments"][1]["label"],"chorus")
            self.assertEqual(result["bars"][1]["section"],"chorus")
            self.assertEqual(result["melody"]["source_content_sha256"],"a"*64)
            chart["key"]="G"
            known=apply_external_engines(chart,"opaque.wav",{"chord_engine":"sheetsage2-refined","known_key":"G"})
            self.assertEqual(known["key"],"G")
            self.assertEqual(known["estimated_key"],"C")
            self.assertEqual(known["analysis_engine"]["key"],"user preset")
            self.assertEqual(known["bars"][0]["chord"],result["bars"][0]["chord"])
            chart["bars"][1]["start"]=.8
            with self.assertRaises(ValueError):apply_external_engines(chart,"opaque.wav",{"chord_engine":"sheetsage2-refined"})

    def test_moss_untimed_and_private_source_receipt(self):
        with tempfile.TemporaryDirectory() as folder:
            source=pathlib.Path(folder)/"opaque.wav";source.write_bytes(b"opaque")
            chart={"duration":1,"bars":[{"start":0,"lyrics":"opaque old","lyrics_source":"auto"}]}
            with patch("chordpilot_engines._runner",return_value=pathlib.Path("/configured")),patch("chordpilot_engines.run_local_engine",return_value="opaque transcript"):
                result=apply_external_engines(chart,source,{"lyrics_engine":"moss-music-8b"})
            self.assertEqual(result["lyrics"]["text"],"opaque transcript")
            self.assertEqual(result["lyrics"]["lines"],[])
            self.assertEqual(result["lyrics"]["timing"],"untimed")
            self.assertNotIn("lyrics",result["bars"][0])
            self.assertEqual(result["lyrics"]["source_path"],str(source))
            self.assertEqual(len(result["lyrics"]["source_content_sha256"]),64)

    def test_dettato_no_drum_hits_does_not_claim_verified_empty_track(self):
        result=parse_dettato_jsonl('{"type":"done","notes":0}',bars=[{"start":0}],duration=1)
        self.assertFalse(result["drums"]["ok"])
        known=parse_dettato_jsonl('{"type":"done","notes":0,"drums_available":true}',bars=[{"start":0}],duration=1)
        self.assertTrue(known["drums"]["ok"])

    def test_rounding_and_model_tail_clip_without_moving_onset(self):
        # Classic duration is saved to millisecond precision. Optional model
        # timestamps must keep source seconds, not fail on that tiny rounding.
        bars=parse_chord_segments('[{"start":0,"end":1.0003,"chord":"C"}]',bars=[{"start":0}],duration=1)
        self.assertEqual(bars[0]["chord_events"][0]["end"],1)
        rows=[{"type":"note_start","index":0,"instrument":"electric_bass","pitch":40,"time":.99,"velocity":75},
              {"type":"note_end","index":0,"time":1.02},{"type":"done","notes":1}]
        result=parse_dettato_jsonl("\n".join(map(json.dumps,rows)),bars=[{"start":0}],duration=1)
        note=result["bars"][0]["bass_events"][0]
        self.assertEqual((note["start"],note["end"],note["attack_start"]),(.99,1,.99))
        rows[1]["time"]=1.5
        with self.assertRaises(ValueError):parse_dettato_jsonl("\n".join(map(json.dumps,rows)),bars=[{"start":0}],duration=1)

    def test_abc_estimated_clock_does_not_stretch_nominal_beats(self):
        abc='M:4/4\nL:1/8\nQ:1/4=120\nK:C\n"C"z4 "D"z4|'
        chart=parse_sheetsage_abc(abc,duration=2.2)
        self.assertEqual(chart["bars"][0]["chord_events"][1]["start"],1)
        self.assertEqual(chart["bars"][0]["chord_events"][-1]["chord"],"N.C.")
        self.assertEqual(chart["bars"][0]["chord_events"][-1]["start"],2)

    def test_abc_barline_tie_accidental_and_spaced_key_and_multivoice_headers(self):
        abc=('X:1\nV:1\nV:2\nM:3/4\nL:1/8\nQ:1/4=120\nK:A minor\n'
             '% Intro\nV:1\nz2 ^F4- | F2 z4 | [M:4/4] [L:1/16] C16 |\n'
             'V:2\n"Am"z6 | "Dm"z6 | [M:4/4] "E7"z8 |\n')
        chart=parse_sheetsage_abc(abc)
        self.assertEqual(chart["key"],"Am")
        self.assertEqual([b["time_signature"] for b in chart["bars"]],["3/4","3/4","4/4"])
        self.assertEqual(chart["bars"][0]["section"],"Intro")
        # Tied ^F across barline keeps MIDI 66 without altering later bars.
        self.assertEqual(chart["melody"]["events"][0]["midi"],66)
        self.assertAlmostEqual(chart["melody"]["events"][0]["end"],2.0)

    def test_abc_multivoice_sections_in_first_voice_not_overwritten_on_chord_voice(self):
        abc=('M:4/4\nL:1/8\nQ:1/4=120\nK:C\n'
             'V:1\n% Intro\nC8 |\n% Verse\nD8 |\n% Chorus\nE8 |\n'
             'V:2\n"C"z8 | "G"z8 | "Am"z8 |\n')
        chart=parse_sheetsage_abc(abc)
        self.assertEqual([b["section"] for b in chart["bars"]],["Intro","Verse","Chorus"])

    def test_abc_late_key_cannot_supply_missing_opening_key(self):
        header='M:4/4\nL:1/8\nQ:1/4=120\n'
        for change in ('K:G\n', '[K:G]'):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "key"):
                parse_sheetsage_abc(header+'"C"F8 |\n'+change+'"G"F8 |')

    def test_abc_initial_inline_key_applies_to_both_voices(self):
        abc='M:4/4\nL:1/8\nQ:1/4=120\n[V:1][K:G]"G"F8 |\n[V:2]F8 |'
        chart=parse_sheetsage_abc(abc)
        self.assertEqual(chart["key"],"G")
        self.assertEqual([t["events"][0]["midi"] for t in chart["tracks"]],[66,66])

    def test_abc_midscore_key_change_updates_voice_spelling_and_keeps_initial_key(self):
        abc=('X:1\nM:4/4\nL:1/8\nQ:1/4=120\n'
             'V:Vocal name="Vocal"\nV:Ins name="Ins"\nK:A\n'
             'V:Vocal\n"A"F4 B4- |\nK:Bb\n"Bb"B4 B2 [K:A] B2 |\n'
             'V:Ins\nF8 |\nK:Bb\nE8 |\n')
        chart=parse_sheetsage_abc(abc)
        self.assertEqual(chart["key"],"A")
        # Voice 1: F in K:A = F#4 (66); B tied across K:Bb keeps B4 (71); next B in K:Bb = Bb4 (70); after [K:A] B = B4 (71).
        self.assertEqual([n["midi"] for n in chart["melody"]["events"]],[66,71,70,71])
        # Voice 2: F in K:A = F#4 (66); E in K:Bb = Eb4 (63).
        ins=next(t for t in chart["tracks"] if t["name"]=="ins")
        self.assertEqual([n["midi"] for n in ins["events"]],[66,63])
        # Modal mid-score keys remain strictly rejected.
        with self.assertRaises(ValueError):
            parse_sheetsage_abc('M:4/4\nL:1/8\nQ:1/4=120\nK:A\n"A"A8 |\nK:D dorian\n"Dm"D8 |\n')
