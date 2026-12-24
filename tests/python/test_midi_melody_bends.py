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

    def test_same_tick_detector_fragment_does_not_disable_unrelated_reviewed_bends(self):
        # Model a real saved-session micro-fragment at a distinct later attack.
        # This is deliberately synthetic regression evidence, not a human label.
        self.chart['melody']['events'] += [
            dict(start=1.9999996,end=2,midi=70), dict(start=2,end=2.4,midi=70)]
        self.raw = json.dumps(dict(chart=self.chart)).encode()
        self.contour['session_sha256'] = hashlib.sha256(self.raw).hexdigest()
        self.contour['notes'].append(dict(index=4,start=2,end=2.4,midi=70,samples=[
            dict(time=2.01+i*.01,midi=70.8,confidence=.95,voiced=True,usable=True) for i in range(4)]))
        _, original=parse_midi(render_midi(self.chart))
        _, result=parse_midi(self.export())
        self.assertEqual(result[:-1],original[:-1])
        notes=lambda t:[e for e in t if e[1] in (0x81,0x91)]
        self.assertEqual(notes(result[-1]),notes(original[-1]))
        wheels=[e for e in result[-1] if e[1]==0xe1]
        self.assertTrue(wheels,"a later same-tick collision must not suppress earlier valid bends")
        from chordpilot_midi import _clock
        _,tick_at=_clock(self.chart,self.chart['bars'])
        self.assertTrue(all(e[0] < tick_at(2) for e in wheels), "ambiguous attack must not bend")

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

    def test_projected_edits_keep_only_exact_bound_contour_notes(self):
        with tempfile.TemporaryDirectory() as t:
            s,c,p,m = (Path(t,k) for k in ('source.json','contour.json','projection.json','out.mid'))
            s.write_bytes(self.raw)
            c.write_text(json.dumps(self.contour))
            melody = dict(self.chart['melody'], events=[
                self.chart['melody']['events'][0],
                dict(start=.5,end=.94,midi=66),
                dict(start=1.02,end=1.4,midi=67),
            ])
            edited = dict(self.chart, melody=melody, bars=[dict(bass_events=[dict(start=0,end=2,midi=43)])])
            p.write_text(json.dumps(edited))
            outcome = export_chart(str(s),'midi',str(m), reviewed_melody_contour=str(c), edited_midi_projection=str(p))
            self.assertEqual(outcome['matched_contours'],1)
            self.assertEqual(outcome['unmatched_contours'],1)
            _,raw = parse_midi(render_midi(edited))
            _,actual = parse_midi(m.read_bytes())
            self.assertEqual(actual[:-1],raw[:-1])
            filter_notes = lambda track:[e for e in track if e[1] in (0x81,0x91)]
            self.assertEqual(filter_notes(actual[-1]),filter_notes(raw[-1]))
            self.assertTrue(any(event[1]==0xe1 for event in actual[-1]))
            first_end = filter_notes(actual[-1])[1][0]
            self.assertTrue(all(event[0]<=first_end for event in actual[-1] if event[1]==0xe1))

    def test_reject_other_grid_or_melody_identity_before_output(self):
        with tempfile.TemporaryDirectory() as t:
            s,c,p,m = (Path(t,k) for k in ('source.json','contour.json','projection.json','out.mid'))
            s.write_bytes(self.raw)
            c.write_text(json.dumps(self.contour))
            m.write_bytes(b'preserve existing output')
            for modified in [dict(self.chart, tempo=121),dict(self.chart,melody=dict(self.chart['melody'],fingerprint='other'))]:
                p.write_text(json.dumps(modified))
                with self.assertRaisesRegex(ValueError,'clock|fingerprint'):
                    export_chart(str(s),'midi',str(m), reviewed_melody_contour=str(c), edited_midi_projection=str(p))
                self.assertEqual(m.read_bytes(),b'preserve existing output')

    def test_isolated_lead_sidecar_is_explicit_and_same_source_for_edits(self):
        melody = self.chart['melody']
        melody['source'] = 'vocals_lead'
        self.raw = json.dumps(dict(chart=self.chart)).encode()
        self.contour['session_sha256'] = hashlib.sha256(self.raw).hexdigest()
        self.contour['melody_source'] = 'vocals_lead'
        _, tracks = parse_midi(self.export('melody'))
        self.assertTrue(any(e[1] == 0xe1 for e in tracks[-1]))
        for wrong in ('vocals', 'vocals_backing', None):
            if wrong is None:
                self.contour.pop('melody_source', None)
            else:
                self.contour['melody_source'] = wrong
            with self.assertRaisesRegex(ValueError, 'source'):
                self.export()
        self.contour['melody_source'] = 'vocals_lead'
        with tempfile.TemporaryDirectory() as t:
            session, contour, projection, target = (Path(t, k) for k in ('source.json','review.json','edited.json','out.mid'))
            session.write_bytes(self.raw)
            contour.write_text(json.dumps(self.contour))
            projection.write_text(json.dumps(self.chart))
            result = export_chart(str(session),'midi',str(target),reviewed_melody_contour=str(contour),edited_midi_projection=str(projection))
            self.assertEqual(result['matched_contours'],2)
            projection.write_text(json.dumps(dict(self.chart, melody=dict(melody, source='vocals'))))
            before = target.read_bytes()
            with self.assertRaisesRegex(ValueError, 'vocal source'):
                export_chart(str(session),'midi',str(target),reviewed_melody_contour=str(contour),edited_midi_projection=str(projection))
            self.assertEqual(target.read_bytes(), before)

    def test_cli_combines_reviewed_drums_bends_and_generated_comp_without_retiming(self):
        import subprocess
        import sys
        from chordpilot_drum_velocity import reviewed_drum_midi

        self.chart['duration'] = 2
        self.chart['bars'][0].update(start=0,chord='Wrong summary',chord_events=[
            dict(start=0,end=.5,chord='C/E'), dict(start=1,end=2,chord='G7')])
        self.raw = json.dumps(dict(chart=self.chart)).encode()
        self.contour['session_sha256'] = hashlib.sha256(self.raw).hexdigest()
        drum = dict(schema=1,session_sha256=self.contour['session_sha256'],
                    hits=[dict(index=0,time=.42,instrument='kick',velocity=101)])
        with tempfile.TemporaryDirectory() as t:
            saved, contour, drums, result = (Path(t,k) for k in ('saved.json','contour.json','drum.json','out.mid'))
            saved.write_bytes(self.raw)
            contour.write_text(json.dumps(self.contour))
            drums.write_text(json.dumps(drum))
            cli = Path(__file__).resolve().parents[2] / 'backend/chordpilot.py'
            cmd = [sys.executable, str(cli), 'export', str(saved), 'midi', str(result),
                   '--reviewed-melody-contour', str(contour), '--reviewed-drum-velocities', str(drums),
                   '--generated-accompaniment']
            run = subprocess.run(cmd,capture_output=True,text=True)
            self.assertEqual(run.returncode,0,run.stdout + run.stderr)
            self.assertEqual(json.loads(run.stdout)['reviewed_attacks'],1)
            resolution, union = parse_midi(result.read_bytes())
            _, bend_only = parse_midi(self.export())
            _, drum_only = parse_midi(reviewed_drum_midi(self.raw,drum)[0])
            self.assertEqual(resolution,960)
            self.assertEqual(len(union),5)
            self.assertEqual(union[:4], [*drum_only[:3], bend_only[3]])
            _, expected = parse_midi(render_midi({**self.chart,
                'accompaniment_events':self.chart['bars'][0]['chord_events']}))
            self.assertEqual(union[4],expected[4])
            self.assertEqual(saved.read_bytes(), self.raw)
            self.assertNotEqual(subprocess.run(cmd,capture_output=True).returncode,0)
            old_result=result.read_bytes()
            result.unlink()
            drum['session_sha256']='0'*64
            drums.write_text(json.dumps(drum))
            stale = subprocess.run(cmd,capture_output=True,text=True)
            self.assertNotEqual(stale.returncode,0)
            self.assertIn('different saved session',stale.stdout+stale.stderr)
            self.assertFalse(result.exists())
            self.assertTrue(old_result.startswith(b'MThd'))

    def test_contour_refuses_corrupt_explicit_saved_vocal_component_receipt(self):
        for receipt in ({"content_sha256":"broken"}, {"content_sha256":"a"*64,"exists":False}):
            self.chart["stems"]={"ok":True,"stems":[{"name":"vocals",**receipt}]}
            self.raw=json.dumps({"chart":self.chart}).encode()
            self.contour["session_sha256"]=hashlib.sha256(self.raw).hexdigest()
            with self.assertRaisesRegex(ValueError,"current saved vocal"):
                self.export()
