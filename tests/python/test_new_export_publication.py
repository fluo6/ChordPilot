"""No rendering in these fault-injection tests: payload bytes are opaque."""
import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from chordpilot_cli import main
from chordpilot_export import export_chart

class InterruptedWriter:
    def __init__(self, handle):
        self.handle = handle
    def __enter__(self):
        self.handle.__enter__()
        return self
    def __exit__(self, *args):
        return self.handle.__exit__(*args)
    def write(self, data):
        self.handle.write(data[:2])
        raise OSError("injected interrupted write")

class NewExportPublicationTests(unittest.TestCase):
    def test_cli_new_exports_never_leave_partial_target_and_allow_retry(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);session=root/'session.json';session.write_text('{"chart":{}}')
            review=root/'review.json';review.write_text('{}')
            commands=[
              ('prepare-drum-velocity-review',root/'template.json',[], 'chordpilot_drum_velocity.make_drum_velocity_template', {"hits":[],"excluded_ambiguous_attacks":0}),
              ('export-reviewed-drum-velocity',root/'drums.mid',[str(review)], 'chordpilot_drum_velocity.reviewed_drum_midi',(b'opaque-payload',0)),
              ('export-saved-click',root/'click.wav',[], 'chordpilot_saved_click.render_saved_click',b'opaque-payload')]
            for command,dest,extra,target,response in commands:
                with self.subTest(command=command),patch(target,return_value=response):
                    args=[command,str(session),*extra,str(dest)]
                    if command=='export-saved-click':args+=['--grouping','saved']
                    real_open=Path.open
                    def interrupted(path,mode='r',*args,**kwargs):
                        handle=real_open(path,mode,*args,**kwargs)
                        if mode.startswith(('x','w')) and (path==dest or '.chordpilot-' in str(path.parent)):
                            return InterruptedWriter(handle)
                        return handle
                    with patch.object(Path,'open',interrupted),contextlib.redirect_stdout(io.StringIO()):
                        self.assertEqual(main(args),1)
                    self.assertFalse(dest.exists(),f'{command} left a partial export')
                    with contextlib.redirect_stdout(io.StringIO()):
                        self.assertEqual(main(args),0)
                        saved=dest.read_bytes()
                        self.assertEqual(main(args),1)
                    self.assertEqual(dest.read_bytes(),saved)
                    self.assertEqual(session.read_text(),'{"chart":{}}')
    def test_combined_review_new_export_never_leaves_partial_target(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);session=root/'session.json';session.write_text('{"chart":{"melody":{"source":"vocals"}}}')
            review=root/'review.json';review.write_text('{}')
            contour=root/'contour.json';contour.write_text('{}')
            dest=root/'out.mid'
            args=dict(reviewed_melody_contour=str(contour),reviewed_drum_velocities=str(review))
            with patch('chordpilot_drum_velocity.match_reviewed_drums',return_value=({},{})),patch('chordpilot_melody_bends.load_melody_contour',return_value=[]),patch('chordpilot_export.render_midi',return_value=b'opaque-payload'):
                real_open=Path.open
                def interrupted(path,mode='r',*args,**kwargs):
                    handle=real_open(path,mode,*args,**kwargs)
                    if mode.startswith(('x','w')) and (path==dest or '.chordpilot-' in str(path.parent)):
                        return InterruptedWriter(handle)
                    return handle
                with patch.object(Path,'open',interrupted),self.assertRaisesRegex(OSError,'interrupted'):
                    export_chart(str(session),'midi',str(dest),**args)
                self.assertFalse(dest.exists())
                export_chart(str(session),'midi',str(dest),**args)
                self.assertEqual(dest.read_bytes(),b'opaque-payload')
                with self.assertRaises(FileExistsError):
                    export_chart(str(session),'midi',str(dest),**args)
                self.assertEqual(dest.read_bytes(),b'opaque-payload')

    def test_late_destination_creation_does_not_overwrite_or_leave_staging(self):
        from chordpilot_common import publish_new_export
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);dest=root/'out'
            real_write=Path.write_bytes
            def publish_competitor(path,payload):
                count=real_write(path,payload)
                if path != dest:
                    real_write(dest,b'other process')
                return count
            with patch.object(Path,'write_bytes',publish_competitor),self.assertRaises(FileExistsError):
                publish_new_export(dest,b'opaque-payload')
            self.assertEqual(dest.read_bytes(),b'other process')
            self.assertEqual(list(root.iterdir()),[dest])
            dest.unlink()
            publish_new_export(dest,b'opaque-payload')
            self.assertEqual(dest.read_bytes(),b'opaque-payload')
            self.assertEqual(list(root.iterdir()),[dest])

    def test_reviewed_export_rejects_changed_saved_session_before_publication(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);session=root/'session.json'
            original=b'{"chart":{"melody":{"source":"vocals"}}}';session.write_bytes(original)
            review=root/'review.json';review.write_text('{}')
            contour=root/'contour.json';contour.write_text('{}')
            dest=root/'out.mid'
            def render(*args,**kw):
                # Modify only a disposable saved project during inference.
                session.write_bytes(original+b' ')
                return b'opaque-payload'
            args=dict(reviewed_melody_contour=str(contour),reviewed_drum_velocities=str(review))
            with patch('chordpilot_drum_velocity.match_reviewed_drums',return_value=({},{})),patch('chordpilot_melody_bends.load_melody_contour',return_value=[]),patch('chordpilot_export.render_midi',side_effect=render):
                with self.assertRaisesRegex((ValueError,RuntimeError),'changed'):
                    export_chart(str(session),'midi',str(dest),**args)
            self.assertFalse(dest.exists())
            session.write_bytes(original)
            with patch('chordpilot_drum_velocity.match_reviewed_drums',return_value=({},{})),patch('chordpilot_melody_bends.load_melody_contour',return_value=[]),patch('chordpilot_export.render_midi',return_value=b'opaque-payload'):
                export_chart(str(session),'midi',str(dest),**args)
            self.assertEqual(dest.read_bytes(),b'opaque-payload')

    def test_contour_only_late_sidecar_change_preserves_previous_output(self):
        import hashlib
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);session=root/'session.json'
            raw=b'{"chart":{"melody":{"ok":true,"source":"vocals","fingerprint":"opaque","events":[]}}}'
            session.write_bytes(raw)
            contour=root/'contour.json'
            review=json.dumps({"schema":1,"usage":"review-evidence-only","session_sha256":hashlib.sha256(raw).hexdigest(),
                               "melody_fingerprint":"opaque","melody_source":"vocals","notes":[]})
            contour.write_text(review)
            dest=root/'out.mid';dest.write_bytes(b'prior-output')
            def render(*args,**kw):
                contour.write_text(review+" ")
                return b'opaque-payload'
            with patch('chordpilot_export.render_midi',side_effect=render),self.assertRaisesRegex(ValueError,'changed'):
                export_chart(str(session),'midi',str(dest),reviewed_melody_contour=str(contour))
            self.assertEqual(dest.read_bytes(),b'prior-output')
            contour.write_text(review)
            with patch('chordpilot_export.render_midi',return_value=b'opaque-payload'):
                export_chart(str(session),'midi',str(dest),reviewed_melody_contour=str(contour))
            self.assertEqual(dest.read_bytes(),b'opaque-payload')

    def test_click_cli_rejects_saved_clock_change_before_publication(self):
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);session=root/'session.json';session.write_text('{"chart":{}}')
            dest=root/'click.wav';argv=['export-saved-click',str(session),str(dest),'--grouping','saved']
            def render(*args):
                session.write_text('{"chart":{}} ')
                return b'opaque-payload'
            with patch('chordpilot_saved_click.render_saved_click',side_effect=render),contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(main(argv),1)
            self.assertFalse(dest.exists())
            session.write_text('{"chart":{}}')
            with patch('chordpilot_saved_click.render_saved_click',return_value=b'opaque-payload'),contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(main(argv),0)
            self.assertEqual(dest.read_bytes(),b'opaque-payload')

    def test_review_receipts_recheck_earlier_input_after_later_digest(self):
        from chordpilot_common import export_receipt, verify_export_receipts
        from chordpilot_cache import file_fingerprint
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);source=root/'session.json';sidecar=root/'review.json'
            source.write_bytes(b'original');sidecar.write_bytes(b'opaque')
            receipts={source:export_receipt(b'original'),sidecar:export_receipt(b'opaque')}
            def fingerprint(p):
                if p==sidecar:
                    stat=source.stat()
                    source.write_bytes(b'replaced')
                    import os
                    os.utime(source,ns=(stat.st_atime_ns,stat.st_mtime_ns))
                return file_fingerprint(p)
            with patch('chordpilot_cache.file_fingerprint',side_effect=fingerprint),self.assertRaisesRegex(ValueError,'changed'):
                verify_export_receipts(receipts)
            source.write_bytes(b'original')
            verify_export_receipts(receipts)

    def test_current_protected_source_alias_created_while_rendering_contour_only(self):
        import hashlib
        with tempfile.TemporaryDirectory() as tmp:
            root=Path(tmp);session=root/'session.json'
            raw=b'{"chart":{"melody":{"ok":true,"source":"vocals","fingerprint":"opaque","events":[]}}}'
            session.write_bytes(raw)
            contour=root/'contour.json'
            contour.write_text(json.dumps({"schema":1,"usage":"review-evidence-only","session_sha256":hashlib.sha256(raw).hexdigest(),
                                         "melody_fingerprint":"opaque","melody_source":"vocals","notes":[]}))
            live=root/'live.wav';live.write_bytes(b'current-source')
            dest=root/'alias.mid'
            argv=['export',str(session),'midi',str(dest),'--reviewed-melody-contour',str(contour),'--protected-path='+str(live)]
            def render(*args,**kwargs):
                import os
                os.link(live, dest)
                return b'opaque-payload'
            with patch('chordpilot_export.render_midi',side_effect=render),contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(main(argv),1)
            self.assertTrue(dest.samefile(live))
            self.assertEqual(live.read_bytes(),b'current-source')
            self.assertFalse(any(p.name.startswith('.chordpilot-') for p in root.iterdir()))
            dest.unlink()
            with patch('chordpilot_export.render_midi',return_value=b'opaque-payload'),contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(main(argv),0)
            self.assertEqual(dest.read_bytes(),b'opaque-payload')
            self.assertEqual(session.read_bytes(),raw)
