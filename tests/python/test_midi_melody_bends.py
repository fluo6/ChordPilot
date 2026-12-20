import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from test_midi_export import parse_midi
from chordpilot_export import export_chart
from chordpilot_midi import render_midi


class MelodyBendsTests(unittest.TestCase):
    def setUp(self):
        self.chart = dict(tempo=120, time_signature='4/4', beat_times=[.25,.75,1.4,1.9],
                          bars=[dict(bass_events=[dict(start=0,end=2,midi=40)])],
                          drums=dict(ok=True, events=[dict(time=.42,instrument='kick')]),
                          melody=dict(ok=True, source='vocals', fingerprint='fixture', events=[
                              dict(start=.2,end=.5,midi=63), dict(start=.5,end=.9,midi=65),
                              dict(start=1,end=1.4,midi=67)]))
        self.raw = json.dumps(dict(chart=self.chart)).encode()
        self.contour = dict(schema=1, usage='review-evidence-only', melody_fingerprint='fixture',
                            session_sha256=hashlib.sha256(self.raw).hexdigest(),
                            parameters=dict(sample_rate=22050,hop_samples=220),
                            notes=[])
        for ni in (0, 2):
            n=self.chart['melody']['events'][ni]
            self.contour['notes'].append({**n,'index':ni,'samples':[
                dict(time=n['start']+(.07+i*.01),midi=n['midi']+v,confidence=.91,
                     voiced=True,usable=True) for i,v in enumerate((.25,.6,.8))]})

    def export(self, track='all', mutate=None):
        with tempfile.TemporaryDirectory() as t:
            s,c,m = (Path(t,k) for k in ('session.json','contour.json','export.mid'))
            s.write_bytes(self.raw)
            c.write_text(json.dumps(self.contour))
            if mutate:
                mutate(s,c)
            export_chart(str(s),'midi',str(m), reviewed_melody_contour=str(c), midi_track=track)
            return m.read_bytes()

    def test_identical_non_melody_tracks_and_note_edges(self):
        _, original = parse_midi(render_midi(self.chart))
        _, result = parse_midi(self.export())
        _, solo = parse_midi(self.export('melody'))
        self.assertEqual(result[:-1], original[:-1])
        self.assertEqual(solo,[result[0],result[-1]])
        notes=lambda t:[e for e in t if e[1] in (0x81,0x91)]
        self.assertEqual(notes(result[-1]),notes(original[-1]))
        events=result[-1]
        cc=[e[2:] for e in events if e[1]==0xb1]
        self.assertEqual(cc,[(101,0),(100,0),(6,2),(38,0),(101,127),(100,127)])
        events=[e for e in events if e[1] in (0x81,0x91,0xe1)]
        state=8192
        for _,status,a,b in events:
            if status==0xe1:
                state=a+128*b
                self.assertTrue(0<=state<=16383)
            elif status==0x91:
                self.assertEqual(state,8192)
        self.assertEqual(state,8192)
        self.assertIn(8192+round(.6*4096),[a+128*b for _,status,a,b in events if status==0xe1])

    def test_empty_or_out_of_range_evidence_preserves_legacy_bytes(self):
        for sample in self.contour['notes'][0]['samples']:
            sample['midi']+=9
        self.contour['notes']=self.contour['notes'][:1]
        self.assertEqual(self.export(),render_midi(self.chart))
        self.contour['notes']=[]
        self.assertEqual(self.export(),render_midi(self.chart))

    def test_session_changes_and_wrong_note_identity_fail_closed(self):
        with self.assertRaisesRegex(ValueError,'saved session'):
            self.export(mutate=lambda s,c:s.write_bytes(s.read_bytes()+b' '))
        self.contour['notes'][0]['midi']=64
        with self.assertRaisesRegex(ValueError,'match'):
            self.export()

    def test_overlap_disables_bends_without_removing_notes(self):
        self.chart['melody']['events'][1]['start']=.49
        self.raw=json.dumps(dict(chart=self.chart)).encode()
        self.contour['session_sha256']=hashlib.sha256(self.raw).hexdigest()
        self.assertEqual(self.export(),render_midi(self.chart))

    def test_gaps_and_unusable_frames_reset_and_do_not_inherit_wheel(self):
        note=self.contour['notes'][0]
        note['samples'] += [
            dict(time=.300,midi=None,confidence=.12,voiced=False,usable=False),
            dict(time=.320,midi=63.05,confidence=.90,voiced=True,usable=True),
            dict(time=.410,midi=63.15,confidence=.90,voiced=True,usable=True),
            dict(time=.420,midi=62.85,confidence=.90,voiced=True,usable=True),
        ]
        _,(_,track)=parse_midi(self.export('melody'))
        wheel=[(q,a+128*b) for q,s,a,b in (e for e in track if e[1]==0xe1)]
        self.assertNotIn(8192+round(.05*4096),[v for _,v in wheel])
        self.assertEqual(wheel[3][1],8192)
        self.assertLess(wheel[3][0],wheel[4][0])

    def test_reviewed_mode_does_not_overwrite_inputs(self):
        with tempfile.TemporaryDirectory() as t:
            s,c=(Path(t,k) for k in ('session.json','contour.json'))
            s.write_bytes(self.raw)
            c.write_text(json.dumps(self.contour))
            with self.assertRaisesRegex(ValueError,'separate output'):
                export_chart(str(s),'midi',str(s),reviewed_melody_contour=str(c))
            self.assertEqual(s.read_bytes(),self.raw)
