"""Read-only host configuration check; never starts a configured engine."""
import contextlib
import io
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from chordpilot_cli import main
from chordpilot_engines import RUNNERS

class EngineAvailabilityTests(unittest.TestCase):
    def test_cli_flags_only_and_no_runner_execution(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder)
            script=root/'private runner.py';marker=root/'executed'
            script.write_text("from pathlib import Path\nPath(%r).touch()\n" % str(marker))
            env={name:'' for name in RUNNERS.values()}
            env[RUNNERS['chordmini']]=str(script)
            env[RUNNERS['chordformer']]='relative/private.py'
            env[RUNNERS['dettato']]=str(root)
            env[RUNNERS['sheetsage2-refined']]=str(root/'absent.py')
            stdout=io.StringIO()
            with patch.dict(os.environ,env),contextlib.redirect_stdout(stdout):
                self.assertEqual(main(['engine-availability']),0)
            self.assertEqual(json.loads(stdout.getvalue()),{'ok':True,'engines':{engine:engine=='chordmini' for engine in RUNNERS}})
            self.assertNotIn(str(root),stdout.getvalue())
            self.assertFalse(marker.exists())
