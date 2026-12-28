"""Structure controls for opt-in notation; no recognizer or audio involved."""
import copy
import unittest
import xml.etree.ElementTree as ET
from chordpilot_export import render_musicxml


def control():
    # Deliberately sparse isolated note fixtures, not composed musical material.
    return {'title':'Export controls','key':'Gb','tempo':120,'time_signature':'4/4','duration':3.5,
            'beat_times':[0,.5,1,1.5,2,2.5,3],
            'bars':[{'start':0,'number':0,'pickup_beats':1,'chord':'Gmaj7/A','section':'Pickup'},
                    {'start':.5,'number':1,'chord':'Dbmaj9','lyrics':'cue & <text>','repeat_start':True,
                     'bass_events':[{'start':.5,'end':2.5,'midi':36,'attack_start':.5}]},
                    {'start':2.5,'number':2,'time_signature':'2/4','chord':'Dm(maj7)','repeat_end':2,
                     'bass_events':[{'start':2.5,'end':3,'midi':36,'attack_start':.5},
                                    {'start':3,'end':3.5,'midi':36,'attack_start':3}]}],
            'melody':{'ok':True,'events':[{'start':.25,'end':.75,'midi':66},
                                          {'start':1,'end':1.25,'midi':68}]},
            'drums':{'ok':True,'events':[{'time':.5,'instrument':'kick','velocity':70},
                                         {'time':.5,'instrument':'hihat','velocity':83},
                                         {'time':2.75,'instrument':'snare'}]}}


def measure_ticks(measure):
    # Max cursor, counting chord members once and backups between voices.
    cursor=high=0
    for node in measure:
        duration=int(node.findtext('duration','0'))
        if node.tag=='backup':
            cursor-=duration
        elif node.tag=='forward' or node.tag=='note' and node.find('chord') is None:
            cursor+=duration
        high=max(high,cursor)
    return high


class MultipartMusicXmlTests(unittest.TestCase):
    def test_no_chord_stays_in_the_chord_row_in_written_scores(self):
        chart = control()
        chart['bars'][1]['chord_events'] = [
            {'start': .5, 'end': 1.5, 'chord': 'Dbmaj9'},
            {'start': 1.5, 'end': 2.5, 'chord': 'N.C.'},
        ]
        before = copy.deepcopy(chart)
        def marker(mode):
            score = ET.fromstring(render_musicxml(chart, mode))
            return score.findall('./part/measure')[1].findall('harmony')[1]

        legacy = marker('chords')
        self.assertIsNotNone(legacy.find('function'))
        self.assertIsNone(legacy.find('root'))
        for mode in ('lead-sheet', 'full-score'):
            nc = marker(mode)
            self.assertEqual(nc.get('placement'), 'above')
            self.assertEqual(nc.findtext('kind'), 'none')
            self.assertEqual(nc.find('kind').get('text'), 'N.C.')
            self.assertEqual(nc.findtext('offset'), '192')
            self.assertIsNone(nc.find('function'))
            self.assertEqual(nc.find('root/root-step').get('text'), '')
        self.assertEqual(chart, before)

    def test_default_mode_equivalent(self):
        self.assertEqual(render_musicxml(control()),render_musicxml(control(),musicxml_mode='chords'))
        with self.assertRaisesRegex(ValueError,'musicxml'):
            render_musicxml(control(),musicxml_mode='unknown')

    def test_lead_sheet_harmony_rehearsal_lyrics_and_tied_pickup(self):
        chart=control();before=copy.deepcopy(chart);xml=ET.fromstring(render_musicxml(chart,'lead-sheet'))
        self.assertEqual(len(xml.findall('./part')),1)
        measures=xml.findall('./part/measure')
        self.assertEqual([measure_ticks(m) for m in measures],[96,384,192])
        self.assertEqual(measures[0].get('implicit'),'yes')
        self.assertEqual(len(xml.findall('.//harmony')),3)
        self.assertIsNotNone(xml.find('.//rehearsal'))
        self.assertIn('cue & <text>',[w.text for w in xml.findall('.//words')])
        self.assertEqual(measures[0].find('.//note[pitch]/tie').get('type'),'start')
        self.assertEqual(measures[1].find('.//note[pitch]/tie').get('type'),'stop')
        self.assertEqual(measures[1].find('.//note[pitch]/pitch/alter').text,'-1')
        self.assertEqual(chart['melody'],before['melody'])

    def test_full_score_bass_ties_and_drum_instruments(self):
        xml=ET.fromstring(render_musicxml(control(),'full-score'))
        parts=xml.findall('part')
        self.assertEqual([p.get('id') for p in parts],['P1','P2','P3'])
        for part in parts:
            self.assertEqual([measure_ticks(m) for m in part.findall('measure')],[96,384,192])
            self.assertEqual(part.findall('measure')[0].get('implicit'),'yes')
            self.assertIsNotNone(part.find('.//repeat[@direction="forward"]'))
            self.assertIsNotNone(part.find('.//repeat[@direction="backward"]'))
        self.assertEqual(parts[1].findtext('.//clef/sign'),'F')
        self.assertEqual(parts[2].findtext('.//clef/sign'),'percussion')
        bass_second=parts[1].findall('measure')[1]
        bass_third=parts[1].findall('measure')[2]
        self.assertIsNotNone(bass_second.find('.//tie[@type="start"]'))
        notes=bass_third.findall('note[pitch]')
        self.assertEqual(len(notes),2)
        self.assertIsNotNone(notes[0].find('tie[@type="stop"]'))
        self.assertIsNone(notes[1].find('tie[@type="stop"]'))
        self.assertEqual(len(parts[2].findall('.//unpitched')),3)
        self.assertEqual(len(parts[2].findall('.//note/chord')),1)
        self.assertTrue(all(n.find('instrument') is not None for n in parts[2].findall('.//note[unpitched]')))
        self.assertTrue(all(n.findtext('midi-channel')=='10' for n in xml.findall('.//midi-instrument')))

    def test_empty_invalid_events_remain_rests(self):
        chart=control();chart['melody']['events']=[{'start':0,'end':1,'midi':True},{'start':0,'end':1,'midi':999}]
        chart['drums']['events']=[{'time':.5,'instrument':'not a drum'}]
        xml=ET.fromstring(render_musicxml(chart,'full-score'))
        self.assertEqual(len(xml.findall('./part[@id="P1"]//pitch')),0)
        self.assertEqual(len(xml.findall('./part[@id="P3"]//unpitched')),0)

    def test_score_overlap_voices_and_close_drum_reattacks(self):
        chart=control()
        chart['melody']['events']=[{'start':.5,'end':1.5,'midi':60},{'start':.75,'end':1,'midi':72}]
        chart['drums']['events']=[{'time':.5,'instrument':'snare'},{'time':.56,'instrument':'snare'}]
        xml=ET.fromstring(render_musicxml(chart,'full-score'))
        measure=xml.find('./part[@id="P1"]/measure[@number="1"]')
        self.assertEqual(measure_ticks(measure),384)
        self.assertEqual(len(measure.findall('backup')),1)
        self.assertEqual({n.findtext('voice') for n in measure.findall('note[pitch]')},{'1','2'})
        self.assertEqual(len(xml.findall('./part[@id="P3"]//unpitched')),2)

    def test_written_key_shifts_pitches_not_drum_hits_or_source_events(self):
        chart=control()
        chart["key"]="Ab";chart["key_offset"]=2
        before=copy.deepcopy(chart)
        xml=ET.fromstring(render_musicxml(chart,"full-score"))
        def midi(node):
            return (int(node.findtext("octave"))+1)*12+dict(C=0,D=2,E=4,F=5,G=7,A=9,B=11)[node.findtext("step")]+int(node.findtext("alter","0"))
        self.assertEqual(set(midi(p) for p in xml.findall('./part[@id="P1"]//pitch')),{68,70})
        self.assertEqual(set(midi(p) for p in xml.findall('./part[@id="P2"]//pitch')),{38})
        self.assertEqual(len(xml.findall('./part[@id="P3"]//unpitched')),3)
        self.assertEqual(chart,before)

    def test_musicxml_mode_is_wired_into_file_export(self):
        import tempfile,json
        from pathlib import Path
        from chordpilot_export import export_chart
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'chart.json';target=root/'output.musicxml'
            source.write_text(json.dumps(control()))
            export_chart(str(source),'musicxml',str(target),musicxml_mode='full-score')
            self.assertEqual(len(ET.parse(target).getroot().findall('part')),3)
            with self.assertRaisesRegex(ValueError,'musicxml'):
                export_chart(str(source),'txt',str(root/'out.txt'),musicxml_mode='full-score')

    def test_normalized_engine_harmonies_keep_structured_inversions(self):
        for symbol in ('Abmaj9','Dm9','G13','D7b9','Dmmaj7','Cadd9','Gmaj7/A','Dm7/G'):
            chart={'title':'Isolated symbol','tempo':120,'time_signature':'4/4','duration':2,
                   'bars':[{'start':0,'chord':symbol}]}
            xml=ET.fromstring(render_musicxml(chart,'full-score'))
            self.assertEqual(len(xml.findall('.//harmony')),1,symbol)
            if '/' in symbol:
                self.assertIsNotNone(xml.find('.//harmony/bass'))

    def test_close_same_pitch_reattacks_do_not_create_duplicate_voices(self):
        chart=control();chart["melody"]["events"]=[
            {"start":.5,"end":.53,"midi":60},{"start":.56,"end":.63,"midi":60}]
        before=copy.deepcopy(chart)
        xml=ET.fromstring(render_musicxml(chart,"lead-sheet"))
        measure=xml.find('./part/measure[@number="1"]')
        attacks=[n for n in measure.findall("note[pitch]") if n.find('tie[@type="stop"]') is None]
        self.assertEqual(len(attacks),2)
        self.assertEqual({n.findtext("voice") for n in attacks},{"1"})
        self.assertIsNone(measure.find("backup"))
        self.assertEqual(measure_ticks(measure),384)
        self.assertTrue(any(n.findtext("type") in ("32nd","64th","128th") for n in attacks))
        self.assertEqual(chart,before)

    def test_unresolvable_written_reattack_has_explicit_metadata(self):
        chart=control();chart["melody"]["events"]=[
            {"start":.5,"end":.5005,"midi":60},{"start":.501,"end":.505,"midi":60}]
        xml=ET.fromstring(render_musicxml(chart,"lead-sheet"))
        measure=xml.find('./part/measure[@number="1"]')
        attacks=[n for n in measure.findall("note[pitch]") if n.find('tie[@type="stop"]') is None]
        self.assertEqual(len(attacks),1)
        report=xml.find('./identification/miscellaneous/miscellaneous-field[@name="ChordPilot written quantization"]')
        self.assertIsNotNone(report)
        self.assertIn("1",report.text)
        self.assertIn("source",report.text.lower())

    def test_offbeat_note_crossing_middle_of_four_four_is_tied_at_beat_three(self):
        chart={'title':'Isolated rhythm','tempo':120,'key':'C','time_signature':'4/4','duration':2,
               'bars':[{'start':0,'chord':'N.C.','bass_events':[{'start':.75,'end':1.5,'midi':36}]}],
               'melody':{'ok':True,'events':[{'start':.75,'end':1.5,'midi':60}]}}
        before=copy.deepcopy(chart)
        xml=ET.fromstring(render_musicxml(chart,'full-score'))
        for part in ('P1','P2'):
            measure=xml.find(f'./part[@id="{part}"]/measure')
            notes=measure.findall('note[pitch]')
            self.assertEqual([int(n.findtext('duration')) for n in notes],[48,96])
            self.assertEqual([[t.get('type') for t in n.findall('tie')] for n in notes],[['start'],['stop']])
            self.assertEqual(measure_ticks(measure),384)
        self.assertEqual(chart,before)
        # A dotted half from the downbeat is already readable; retain it.
        chart['melody']['events']=[{'start':0,'end':1.5,'midi':60}]
        measure=ET.fromstring(render_musicxml(chart,'lead-sheet')).find('./part/measure')
        self.assertEqual([int(n.findtext('duration')) for n in measure.findall('note[pitch]')],[288])

    def test_non_quarter_sheetsage_beats_and_final_compound_bar_timing(self):
        # SheetSage emits quarter-note beat_times in 6/8 and 2/2.
        c68={'title':'6/8','tempo':120,'time_signature':'6/8','duration':3.0,
             'beat_times':[0.0,0.5,1.0,1.5,2.0,2.5],
             'bars':[{'start':0.0,'time_signature':'6/8','chord_events':[{'start':0.0,'end':0.75,'chord':'C'},{'start':0.75,'end':1.5,'chord':'G'}]},
                     {'start':1.5,'time_signature':'6/8','chord_events':[{'start':1.5,'end':3.0,'chord':'Am'}]}],
             'melody':{'ok':True,'events':[{'start':0.0,'end':0.75,'midi':60},{'start':0.75,'end':1.5,'midi':67}]}}
        xml68=ET.fromstring(render_musicxml(c68,'lead-sheet'))
        m1=xml68.find('./part/measure[@number="1"]')
        self.assertEqual(m1.findall('harmony')[1].findtext('offset'),'144')
        self.assertEqual([int(n.findtext('duration')) for n in m1.findall('note[pitch]')],[144,144])
        # Final bar of compound 6/8 with dotted-quarter beats and trailing tail.
        c68_final={'title':'6/8 tail','tempo':120,'time_signature':'6/8','duration':3.2,
                   'beat_times':[0.0,0.75,1.5,2.25],
                   'bars':[{'start':0.0,'time_signature':'6/8','chord_events':[{'start':0.0,'end':1.5,'chord':'C'}]},
                           {'start':1.5,'time_signature':'6/8','chord_events':[{'start':1.5,'end':2.25,'chord':'G'},{'start':2.25,'end':3.2,'chord':'D'}]}]}
        m2=ET.fromstring(render_musicxml(c68_final,'lead-sheet')).findall('./part/measure')[1]
        self.assertEqual(m2.findall('harmony')[1].findtext('offset'),'144')

    def test_simultaneous_equal_pitches_use_chord_not_duplicate_voices_and_clean_drums_and_nc_above(self):
        chart={'title':'Engraving','key':'Gb','tempo':120,'time_signature':'4/4','duration':2.0,
               'bars':[{'start':0.0,'chord':'N.C.'}],
               'melody':{'ok':True,'events':[
                   {'start':0.0,'end':1.0,'midi':71},  # Cb5 in Gb major
                   {'start':0.0,'end':1.0,'midi':66}]}, # Gb4 simultaneous dyad
               'drums':{'ok':True,'events':[
                   {'time':0.0,'instrument':'hihat'},{'time':0.25,'instrument':'hihat'},
                   {'time':0.5,'instrument':'hihat'},{'time':0.75,'instrument':'hihat'}]}}
        xml=ET.fromstring(render_musicxml(chart,'full-score'))
        p1=xml.find('./part[@id="P1"]/measure')
        self.assertEqual(p1.find('harmony').get('placement'),'above')
        self.assertIsNone(p1.find('backup'))
        self.assertEqual(len(p1.findall('note/chord')),1)
        steps={(n.findtext('pitch/step'),n.findtext('pitch/alter','0'),n.findtext('pitch/octave')) for n in p1.findall('note[pitch]')}
        self.assertIn(('C','-1','5'),steps)
        p3=xml.find('./part[@id="P3"]/measure')
        self.assertEqual([int(n.findtext('duration')) for n in p3.findall('note[unpitched]')],[48,48,48,48])

    def test_more_than_four_independent_voices_spill_to_staff_not_silent_import_loss(self):
        # Native MuseScore accepts a maximum of four independent voices on each
        # staff; it silently omitted the last staggered held notes on import.
        chart={'title':'Independent overlap fixture','key':'C','tempo':120,'time_signature':'4/4','duration':6,
               'beat_times':[i/2 for i in range(13)],'bars':[{'start':x,'number':i+1,'chord':'N.C.'}for i,x in enumerate((0,2,4))],
               'melody':{'ok':True,'events':[{'start':i*.25,'end':2.5+i*.25,'midi':60+i} for i in range(6)]}}
        original=copy.deepcopy(chart)
        legacy=render_musicxml(chart)
        for mode in ('lead-sheet','full-score'):
            lead=ET.fromstring(render_musicxml(chart,mode)).find('part')
            first=lead.find('measure/attributes')
            self.assertEqual(first.findtext('staves'),'2')
            self.assertEqual([(c.get('number'),c.findtext('sign'))for c in first.findall('clef')],[('1','G'),('2','G')])
            self.assertEqual([measure_ticks(m)for m in lead],[384,384,384])
            attacks=[n for n in lead.findall('measure/note[pitch]') if n.find('tie[@type="stop"]') is None]
            self.assertEqual(len(attacks),6)
            self.assertEqual(sum(n.findtext('staff')=='2' for n in attacks),2)
            self.assertEqual({n.findtext('staff')for n in lead.findall('measure')[2].findall('note[rest]')},{'1','2'})
        self.assertEqual(chart,original)
        self.assertEqual(render_musicxml(chart),legacy)
        simple=ET.fromstring(render_musicxml(control(),'lead-sheet'))
        self.assertIsNone(simple.find('part/measure/attributes/staves'))
        self.assertIsNone(simple.find('part/measure/note/staff'))
