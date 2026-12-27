import io
import struct
import unittest
import wave

from chordpilot_saved_click import render_saved_click, saved_click_events


def chart(beats, starts, meters, duration):
    return {"beat_times": beats, "bars": [
        {"start": start, "time_signature": meter}
        for start, meter in zip(starts, meters)
    ], "duration": duration, "time_signature": meters[0]}


class SavedClickTests(unittest.TestCase):
    def test_pickup_stays_at_source_time_and_new_meter_marks_actual_downbeat(self):
        c = chart([.30, 1.02, 1.70, 2.40, 3.10, 3.78, 4.44, 5.10, 5.76, 6.44],
                  [.30, 2.40, 5.10], ['4/4','4/4','3/4'], 7.10)
        self.assertEqual(saved_click_events(c, 'saved')[:4], [(.30,True),(1.02,False),(1.70,False),(2.40,True)])
        self.assertEqual([s for s,a in saved_click_events(c,'saved') if a], [.30,2.40,5.10])
        with wave.open(io.BytesIO(render_saved_click(c,'saved'))) as w:
            self.assertEqual((w.getframerate(),w.getnchannels(),w.getnframes()),(48000,1,340800))
            pcm=struct.unpack('<340800h',w.readframes(w.getnframes()))
        self.assertFalse(any(pcm[:14400]))
        self.assertTrue(all(pcm[round(s*48000)] for s in c['beat_times']))
        self.assertGreater(max(pcm[115200:115350]),max(pcm[48960:49110]))

    def test_explicit_pickup_pulses_never_receive_a_false_downbeat(self):
        c=chart([0,.5,1,1.5,2,2.5],[0,1],['4/4','4/4'],3)
        c['bars'][0]['pickup_beats']=2
        self.assertEqual(saved_click_events(c,'saved'),
                         [(0,False),(.5,False),(1,True),(1.5,False),(2,False),(2.5,False)])
        with wave.open(io.BytesIO(render_saved_click(c,'saved'))) as w:
            pcm=struct.unpack('<144000h',w.readframes(w.getnframes()))
        self.assertLess(abs(pcm[0]),abs(pcm[48000]))

    def test_saved_pulses_before_first_full_bar_are_kept_unaccented(self):
        c=chart([.1,.6,1.1,1.6,2.1,2.6],[1.1],['4/4'],3.1)
        self.assertEqual(saved_click_events(c,'saved'),
                         [(.1,False),(.6,False),(1.1,True),(1.6,False),(2.1,False),(2.6,False)])
        # A deliberately grouped compound click cannot guess phase from
        # a pre-bar pulse; leave this unresolved.
        c['time_signature']='6/8';c['bars'][0]['time_signature']='6/8'
        c['beat_times']=[.1,.6,1.1,1.6]
        with self.assertRaisesRegex(ValueError,'before the first'):
            saved_click_events(c,'dotted-quarter')

    def test_compound_pickup_does_not_claim_dotted_quarter_phase_from_pulse_count(self):
        c = chart([0,.2,.4,.6,.8,1.0,1.2,1.4], [0,.4], ['6/8','6/8'], 1.6)
        c['bars'][0]['pickup_beats'] = 2
        # The two pickup pulses have identical spacing to the six pulses in
        # the next measure. Counting two in the pickup cannot establish that
        # they are already compound beats.
        self.assertEqual(saved_click_events(c,'saved')[:3],[(0,False),(.2,False),(.4,True)])
        with self.assertRaisesRegex(ValueError,'pickup'):
            saved_click_events(c,'dotted-quarter')

    def test_irregular_compound_pulses_are_selected_not_averaged(self):
        c=chart([0,.21,.42,.63,.86,1.09,1.32,1.54,1.75,1.97,2.22,2.47],
                 [0,1.32],['6/8','6/8'],2.72)
        self.assertEqual(saved_click_events(c,'dotted-quarter'),[(0,True),(.63,False),(1.32,True),(1.97,False)])
        two=chart([0,.63,1.32,1.97],[0,1.32],['6/8','6/8'],2.72)
        self.assertEqual(saved_click_events(two,'dotted-quarter'),saved_click_events(c,'dotted-quarter'))
        with self.assertRaisesRegex(ValueError,'6/8'):
            saved_click_events(chart([0,.21,.42,1.32,1.54,1.97],[0,1.32],['6/8','6/8'],2.72),'dotted-quarter')

    def test_missing_or_inconsistent_grid_is_not_invented(self):
        for beats in ([],[0,1,.5],[0,float('nan'),1],[0,1,1]):
            with self.subTest(beats=beats),self.assertRaises(ValueError):
                saved_click_events(chart(beats,[0],['4/4'],2),'saved')
        with self.assertRaisesRegex(ValueError,'anchor'):
            saved_click_events(chart([.1,.6,1.1],[.2],['4/4'],2),'saved')

    def test_terminal_grid_anchor_is_not_an_audible_click(self):
        c=chart([0,.5,1,1.5,2],[0],['4/4'],2)
        self.assertEqual(saved_click_events(c,'saved'),[(0,True),(.5,False),(1,False),(1.5,False)])
        with wave.open(io.BytesIO(render_saved_click(c,'saved'))) as w:
            self.assertEqual(w.getnframes(),96000)
        compound=chart([0,.25,.5,.75,1,1.25,1.5],[0],['6/8'],1.5)
        self.assertEqual(saved_click_events(compound,'dotted-quarter'),[(0,True),(.75,False)])
        c['beat_times'][-1]=2.01
        with self.assertRaises(ValueError): saved_click_events(c,'saved')

    def test_bar_local_meter_reverts_to_chart_default_on_following_bars(self):
        c = {"duration": 4.0, "time_signature": "4/4", "beat_times": [0.0, 0.75, 1.5, 2.5],
             "bars": [{"start": 0.0, "time_signature": "6/8"}, {"start": 1.5}]}
        with self.assertRaisesRegex(ValueError, "6/8"):
            saved_click_events(c, "dotted-quarter")

    def test_terminal_anchor_strip_still_requires_two_audible_pulses(self):
        with self.assertRaisesRegex(ValueError, "beat times"):
            saved_click_events({"duration": 1.0, "time_signature": "4/4", "beat_times": [0.0, 1.0],
                                "bars": [{"start": 0.0}]}, "saved")

if __name__ == '__main__':
    unittest.main()
