import hashlib,json,unittest
from chordpilot_midi import render_midi
from chordpilot_drum_velocity import reviewed_drum_midi
from test_midi_export import parse_midi

class ReviewedVelocityTests(unittest.TestCase):
    def setUp(self):
        self.chart={"duration":4,"tempo":120,"time_signature":"4/4","bars":[{"start":0,"bass_events":[{"start":.2,"end":.3,"midi":48}]}],"drums":{"ok":True,"events":[{"time":.5,"instrument":"snare","score":.99},{"time":.501,"instrument":"kick","score":.4},{"time":1,"instrument":"snare","velocity":115},{"time":1.5,"instrument":"snare"}]}}
        self.saved=json.dumps({"chart":self.chart}).encode()
        self.doc={"schema":1,"session_sha256":hashlib.sha256(self.saved).hexdigest(),"hits":[{"index":0,"time":.5,"instrument":"snare","velocity":42},{"index":2,"time":1,"instrument":"snare","velocity":105}]}

    def test_only_exact_drum_velocity_bytes_change(self):
        plain=render_midi(self.chart)
        coloured,applied=reviewed_drum_midi(self.saved,self.doc)
        self.assertEqual(applied,2)
        self.assertEqual([(a,b) for a,b in zip(plain,coloured) if a!=b],[(80,42),(80,105)])
        _,tracks=parse_midi(coloured)
        self.assertEqual([e[3] for e in tracks[-1] if e[1]==0x99],[42,80,105,80])
        self.assertEqual(reviewed_drum_midi(self.saved,{**self.doc,"hits":[]}), (plain,0))

    def test_stale_mismatched_or_ambiguous_hits_fail_closed(self):
        for change in ({"time":.51},{"instrument":"tom"},{"velocity":0},{"velocity":128},{"velocity":True},{"index":20}):
            with self.subTest(change=change),self.assertRaises(ValueError):
                reviewed_drum_midi(self.saved,{**self.doc,"hits":[{**self.doc["hits"][0],**change}]})
        for doc in ({**self.doc,"session_sha256":"0"*64},{**self.doc,"hits":self.doc["hits"]*2}):
            with self.assertRaises(ValueError):reviewed_drum_midi(self.saved,doc)
        self.chart["drums"]["events"].append({"time":.50001,"instrument":"snare"})
        raw=json.dumps({"chart":self.chart}).encode()
        with self.assertRaisesRegex(ValueError,"ambigu"):
            reviewed_drum_midi(raw,{**self.doc,"session_sha256":hashlib.sha256(raw).hexdigest()})

    def test_template_is_bound_to_saved_bytes_and_blank_means_neutral(self):
        from chordpilot_drum_velocity import make_drum_velocity_template
        self.chart["drums"]["events"].append({"time":.50001,"instrument":"snare"})
        raw=json.dumps({"chart":self.chart},indent=2).encode()
        template=make_drum_velocity_template(raw)
        self.assertEqual(template["session_sha256"],hashlib.sha256(raw).hexdigest())
        self.assertEqual([h["index"] for h in template["hits"]],[1,2,3])
        self.assertEqual(template["excluded_ambiguous_attacks"],2)
        self.assertTrue(all(h["velocity"] is None and "score" not in h for h in template["hits"]))
        plain=render_midi(self.chart)
        self.assertEqual(reviewed_drum_midi(raw,template),(plain,0))
        template["hits"][0]["velocity"]=34
        after,n=reviewed_drum_midi(raw,template)
        self.assertEqual(n,1)
        self.assertEqual([(a,b) for a,b in zip(plain,after) if a!=b],[(80,34)])
        with self.assertRaisesRegex(ValueError,"different saved session"):
            reviewed_drum_midi(raw+b"\n",template)
        with self.assertRaises(ValueError):
            reviewed_drum_midi(raw,{**template,"allow_blank_velocities":False})
        broken={**template,"hits":[{**template["hits"][1],"time":.123}]}
        with self.assertRaisesRegex(ValueError,"does not match"):
            reviewed_drum_midi(raw,broken)
        missing={k:v for k,v in template["hits"][1].items() if k!="velocity"}
        with self.assertRaisesRegex(ValueError,"integer"):
            reviewed_drum_midi(raw,{**template,"hits":[missing]})

    def test_no_template_for_stale_or_missing_drum_analysis(self):
        from chordpilot_drum_velocity import make_drum_velocity_template
        for drums in ({},{"ok":True,"stale":True,"events":self.chart["drums"]["events"]}):
            raw=json.dumps({"chart":{**self.chart,"drums":drums}}).encode()
            with self.assertRaisesRegex(ValueError,"current drum analysis"):
                make_drum_velocity_template(raw)

    def test_new_template_cli_refuses_overwrite_and_roundtrips(self):
        from pathlib import Path
        import subprocess,sys,tempfile
        cli=Path(__file__).resolve().parents[2]/"backend"/"chordpilot.py"
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            source,output=root/"original.json",root/"review.json"
            source.write_bytes(self.saved)
            call=[sys.executable,str(cli),"prepare-drum-velocity-review",str(source),str(output)]
            run=subprocess.run(call,capture_output=True,text=True)
            self.assertEqual(run.returncode,0,run.stderr)
            self.assertEqual(json.loads(run.stdout)["eligible_attacks"],4)
            before=output.read_bytes()
            self.assertEqual(reviewed_drum_midi(self.saved,json.loads(before)),(render_midi(self.chart),0))
            again=subprocess.run(call,capture_output=True,text=True)
            self.assertNotEqual(again.returncode,0)
            self.assertEqual(output.read_bytes(),before)
            self.assertEqual(source.read_bytes(),self.saved)

    def test_review_templates_refuse_corrupt_explicit_saved_component_receipt(self):
        from chordpilot_drum_velocity import make_drum_velocity_template, match_reviewed_drums
        for receipt in ({"content_sha256":"broken"}, {"content_sha256":"a"*64,"exists":False}):
            self.chart["stems"]={"ok":True,"stems":[{"name":"drums",**receipt}]}
            raw=json.dumps({"chart":self.chart}).encode()
            with self.assertRaisesRegex(ValueError,"current drum"):
                make_drum_velocity_template(raw)
            with self.assertRaisesRegex(ValueError,"current drum"):
                match_reviewed_drums(raw,{**self.doc,"session_sha256":hashlib.sha256(raw).hexdigest()})
        self.chart["stems"]={"ok":True,"stems":[{"name":"drums"}]}
        raw=json.dumps({"chart":self.chart}).encode()
        self.assertTrue(make_drum_velocity_template(raw)["hits"])
