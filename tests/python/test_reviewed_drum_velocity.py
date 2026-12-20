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
