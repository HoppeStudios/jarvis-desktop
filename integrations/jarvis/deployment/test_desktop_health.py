import json
import os
from pathlib import Path
import tempfile
import time
import types
import unittest
from unittest.mock import patch
import uuid
from desktop_package import Deferred
from desktop_windows import Windows, validate_native_health


class HealthTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(dir=os.environ.get('PI_SCRATCH_DIR')); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name); (self.root/'.pi-desktop').mkdir()
        self.metadata = self.root/'.pi-desktop/mcp-control.json'; self.metadata.write_text(json.dumps({'pid': 10}))
        self.plan = {'destination': str(self.root/'installed'), 'source': str(self.root/'source'), 'createdNs': time.time_ns()-10**9}
        self.created = (time.time_ns()//100)+116444736000000000
        self.rows = [{'pid': 10, 'ppid': 1, 'name': 'PI-Desktop.exe', 'exe': str(self.root/'installed/PI-Desktop.exe'), 'command': 'desktop', 'created': self.created},
                     {'pid': 11, 'ppid': 10, 'name': 'pi-desktop-host-core.exe', 'exe': str(self.root/'installed/resources/bin/pi-desktop-host-core.exe'), 'command': 'host', 'created': self.created}]
        self.voice = {'nativeWake': {'ownerId': str(uuid.uuid4()), 'paused': True, 'listening': False, 'error': None}}
        self.health = {'ok': True, 'version': 'fixture'}
        outer = self
        class Client:
            def invoke(self, operation): return outer.health if operation == 'app/health' else outer.voice
            def close(self): pass
        self.module = types.SimpleNamespace(Client=Client)
        self.windows = Windows.__new__(Windows); self.windows.root = self.root
        self.windows.snapshot = lambda: self.rows
        self.loader = types.SimpleNamespace(exec_module=lambda module: None)
    def check(self):
        with patch('desktop_windows.Path.home', return_value=self.root), \
             patch('desktop_windows.asar_version', return_value='fixture'), \
             patch('desktop_windows.importlib.util.spec_from_file_location', return_value=types.SimpleNamespace(loader=self.loader)), \
             patch('desktop_windows.importlib.util.module_from_spec', return_value=self.module):
            return self.windows.health(self.plan)
    def test_fresh_exact_generation_and_paused_owner(self): self.assertTrue(self.check())
    def test_old_generation_refused(self):
        self.plan['createdNs'] = time.time_ns()+10**9
        with self.assertRaises(Deferred): self.check()
    def test_wrong_host_parent_refused(self):
        self.rows[1]['ppid'] = 999
        with self.assertRaises(Deferred): self.check()
    def test_wrong_metadata_owner_refused(self):
        self.metadata.write_text(json.dumps({'pid': 999}))
        with self.assertRaises(Deferred): self.check()
    def test_changed_endpoint_refused(self):
        def invoke(operation):
            self.metadata.write_text(json.dumps({'pid': 10, 'changed': True}))
            return self.health if operation == 'app/health' else self.voice
        self.module.Client = lambda: types.SimpleNamespace(invoke=invoke, close=lambda: None)
        with self.assertRaises(Deferred): self.check()
    def test_changed_host_generation_refused(self):
        changed = [dict(row) for row in self.rows]; changed[1]['created'] += 1
        snapshots = iter([self.rows, changed]); self.windows.snapshot = lambda: next(snapshots)
        with self.assertRaises(Deferred): self.check()
    def test_version_or_owner_fault_refused(self):
        self.health['version'] = 'old'
        with self.assertRaises(Deferred): self.check()
        self.health['version'] = 'fixture'; self.voice['nativeWake']['error'] = 'fixture fault'
        with self.assertRaises(Deferred): self.check()
    def test_unknown_or_inconsistent_native_health_refused(self):
        for wake in (None, {}, {'ownerId': 'invalid'},
                     {'ownerId': str(uuid.uuid4()), 'paused': True, 'listening': True},
                     {'ownerId': str(uuid.uuid4()), 'paused': False, 'listening': False}):
            with self.subTest(wake=wake), self.assertRaises(Deferred): validate_native_health(wake)


if __name__ == '__main__': unittest.main()
