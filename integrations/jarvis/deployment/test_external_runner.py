import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from desktop_package import Deferred, digest, save
from external_runner import Runner, load_job


class Port:
    state = False
    def closed(self): return self.state


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.environ.get('PI_SCRATCH_DIR'))
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.exe = self.root/'fixture.exe'; self.exe.write_bytes(b'not executed')
        self.job = {'version': 1, 'expiresNs': time.time_ns()+60*10**9,
                    'pins': {str(self.exe): digest(self.exe)},
                    'steps': [{'argv': [str(self.exe), 'fixture'], 'closed': True}]}
        self.path = self.root/'job.json'; save(self.path, self.job)
        self.status = self.root/'job.status.json'; self.cancel = self.root/'job.cancel'
        self.port = Port(); self.calls = []
        self.runner = Runner(self.job, digest(self.path), self.status, self.cancel, self.port,
                             execute=lambda argv: self.calls.append(argv) or 0, sleep=lambda _: None)
    def phase(self): return json.loads(self.status.read_bytes())['phase']
    def test_active_and_unknown_wait_until_closed(self):
        states = iter([None, False, True])
        self.port.closed = lambda: next(states)
        self.assertTrue(self.runner.run()); self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.phase(), 'completed')
    def test_cancel_while_waiting_never_launches(self):
        self.runner.sleep = lambda _: self.cancel.touch()
        self.assertFalse(self.runner.run()); self.assertFalse(self.calls)
        self.assertEqual(self.phase(), 'cancelled')
    def test_expiration_never_launches(self):
        self.runner.now = lambda: self.job['expiresNs']
        self.assertFalse(self.runner.run()); self.assertEqual(self.phase(), 'expired')
        self.assertFalse(self.calls)
    def test_changed_input_while_waiting_never_launches(self):
        self.runner.sleep = lambda _: self.exe.write_bytes(b'changed')
        with self.assertRaises(Deferred): self.runner.run()
        self.assertEqual(self.phase(), 'deferred'); self.assertFalse(self.calls)
    def test_existing_receipt_is_never_replayed_or_overwritten(self):
        save(self.status, {'jobSha256': digest(self.path), 'phase': 'completed'})
        old = self.status.read_bytes()
        self.assertFalse(self.runner.run()); self.assertEqual(self.status.read_bytes(), old)
        self.assertFalse(self.calls)
    def test_existing_lock_blocks_duplicate(self):
        self.status.with_suffix('.runner.lock').touch()
        with self.assertRaises(FileExistsError): self.runner.run()
        self.assertFalse(self.calls)
    def test_failure_stops_next_step(self):
        self.port.state = True
        self.job['steps'] *= 2
        self.runner.execute = lambda argv: self.calls.append(argv) or 9
        self.assertFalse(self.runner.run()); self.assertEqual(self.phase(), 'failed')
        self.assertEqual(len(self.calls), 1)
    def test_cancel_after_action_prevents_next_not_inflight_action(self):
        self.port.state = True; self.job['steps'] *= 2
        def execute(argv):
            self.calls.append(argv); self.cancel.touch(); return 0
        self.runner.execute = execute
        self.assertFalse(self.runner.run()); self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.phase(), 'cancelled')
    def test_explicit_nonclosed_health_step_does_not_require_absent_app(self):
        self.job['steps'][0]['closed'] = False
        self.assertTrue(self.runner.run()); self.assertEqual(len(self.calls), 1)
    def test_manifest_review_and_executable_pin(self):
        self.assertEqual(load_job(self.path, digest(self.path)), self.job)
        with self.assertRaises(Deferred): load_job(self.path, '0'*64)
        self.job['pins'] = {'foreign': '0'*64}; save(self.path, self.job)
        with self.assertRaises(Deferred): load_job(self.path, digest(self.path))


if __name__ == '__main__': unittest.main()
