import json
import pathlib
import subprocess
import sys
import tempfile
import time
import unittest

SCRIPT = str(pathlib.Path(__file__).with_name('muse-exec-supervisor.py'))


class SupervisorTests(unittest.TestCase):
    def test_success_and_stdin(self):
        with tempfile.TemporaryDirectory() as root:
            receipt = pathlib.Path(root) / 'receipt.json'
            result = subprocess.run([sys.executable, SCRIPT, '--receipt', str(receipt),
                '--deadline', '5', '--', sys.executable, '-c',
                'import sys; assert sys.stdin.read() == "synthetic-canary"'], input='synthetic-canary', text=True)
            self.assertEqual(result.returncode, 0)
            self.assertTrue(json.loads(receipt.read_text())['cleanupConfirmed'])
            self.assertNotIn('canary', receipt.read_text())

    def test_timeout_reaps_escaped_session(self):
        with tempfile.TemporaryDirectory() as root:
            receipt = pathlib.Path(root) / 'receipt.json'
            code = 'import os,time; p=os.fork(); os.setsid() if p==0 else None; time.sleep(60)'
            result = subprocess.run([sys.executable, SCRIPT, '--receipt', str(receipt),
                '--deadline', '.2', '--', sys.executable, '-c', code], timeout=12)
            self.assertEqual(result.returncode, 124)
            proof = json.loads(receipt.read_text())
            self.assertTrue(proof['cleanupConfirmed'])
            self.assertTrue(proof['timedOut'])

    def test_cancel_reaps_child(self):
        with tempfile.TemporaryDirectory() as root:
            receipt = pathlib.Path(root) / 'receipt.json'
            child = subprocess.Popen([sys.executable, SCRIPT, '--receipt', str(receipt),
                '--deadline', '30', '--', sys.executable, '-c', 'import time; time.sleep(60)'])
            time.sleep(.2)
            child.terminate()
            self.assertNotEqual(child.wait(timeout=12), 0)
            proof = json.loads(receipt.read_text())
            self.assertTrue(proof['cleanupConfirmed'])
            self.assertTrue(proof['cancelled'])


if __name__ == '__main__':
    unittest.main()
