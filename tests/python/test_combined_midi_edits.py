"""Combined reviewed MIDI transport, not inferred human performance dynamics."""
import copy
import hashlib
import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "backend"))
from chordpilot_export import export_chart
from test_midi_export import parse_midi

class CombinedEditedMidiTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup); self.dir=Path(self.temp.name)
        self.chart={'tempo':120,'time_signature':'4/4','bars':[{'start':0,'chord_events':[{'start':0,'end':1,'chord':'D/F#'}],
                    'bass_events':[{'start':0,'end':1,'midi':45}]},{'start':2,'time_signature':'3/4','bass_events':[]}],
                    'drums':{'ok':True,'fingerprint':'kit-a','events':[{'time':.5,'instrument':'snare'},{'time':1,'instrument':'kick'},{'time':1.5,'instrument':'tom'}]},
                    'melody':{'ok':True,'source':'vocals','fingerprint':'voice-a','events':[{'start':.5,'end':1,'midi':68}]}}
        self.raw=json.dumps({'chart':self.chart}).encode();self.digest=hashlib.sha256(self.raw).hexdigest()
        (self.dir/'source').write_bytes(self.raw)
        self.review={'schema':1,'session_sha256':self.digest,'hits':[dict(index=i,velocity=v,**hit) for i,(v,hit) in enumerate(zip([47,99,114],self.chart['drums']['events']))]}
        self.bends={'schema':1,'usage':'review-evidence-only','session_sha256':self.digest,'melody_fingerprint':'voice-a','notes':[]}
        for path,obj in [('drums',self.review),('bends',self.bends)]: (self.dir/path).write_text(json.dumps(obj))
    def export(self,edit):
        (self.dir/'edits').write_text(json.dumps(edit))
        return export_chart(str(self.dir/'source'),'midi',str(self.dir/'result.mid'),edited_midi_projection=str(self.dir/'edits'),
            reviewed_melody_contour=str(self.dir/'bends'),reviewed_drum_velocities=str(self.dir/'drums'),generated_accompaniment=True)
    def test_accepts_only_exact_unambiguous_same_clock_source_strikes(self):
        edit=copy.deepcopy(self.chart);edit['drums']['events'][1]['time']+=.00001 # same tick is not same source time
        edit['drums']['events'].append({'time':1.50001,'instrument':'tom'}) # collision must remain neutral
        edit['drums']['events'].reverse();edit['bars'][0]['bass_events'][0]['midi']=53
        edited=self.export(edit)
        self.assertEqual((edited['reviewed_attacks'],edited['skipped_reviewed_attacks']),(1,2))
        _,ts=parse_midi((self.dir/'result.mid').read_bytes())
        self.assertEqual([(e[2],e[3]) for track in ts for e in track if e[1]==0x99],[(38,47),(36,80),(47,80)])
        self.assertIn(53,[e[2] for tr in ts for e in tr if e[1]==0x90]);self.assertEqual((self.dir/'source').read_bytes(),self.raw)
    def test_changed_or_stale_detector_and_clock_fail_closed(self):
        for changes in ({'fingerprint':'foreign'},{'stale':True},{'ok':False},{'fingerprint':''}):
            edit=copy.deepcopy(self.chart);edit['drums'].update(changes)
            with self.assertRaisesRegex(ValueError,'drum analysis'):self.export(edit)
            self.assertFalse((self.dir/'result.mid').exists())
        edit=copy.deepcopy(self.chart);edit['bars'][1]['start']=2.1
        with self.assertRaisesRegex(ValueError,'clock'):self.export(edit)
        self.assertFalse((self.dir/'result.mid').exists())
