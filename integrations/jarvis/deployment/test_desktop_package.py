import contextlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import unittest
from desktop_package import Deployment, Deferred, MAIN, HOST, SENTINEL, make_plan, inventory, canonical, digest, load_plan, save
from desktop_windows import Windows, asar_version

class Ports:
    def __init__(self): self.state=True; self.ok=True; self.scan_count=0; self.count=0; self.fail_at=None; self.change=None
    def closed(self): return self.state
    def scan(self,source): self.scan_count+=1
    def checkpoint(self,name):
        self.count+=1
        if self.change: self.change(name)
        if self.count==self.fail_at: raise OSError('controlled interruption')
    def exclusive(self,path): return open(path,'r+b',buffering=0)
    def health(self,plan): return self.ok

class DeploymentTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory(dir=os.environ.get('PI_SCRATCH_DIR')); self.addCleanup(self.temp.cleanup)
        self.root=Path(self.temp.name); self.source=self.root/'candidate'; self.target=self.root/'installed'
        for root,value in ((self.source,b'new'),(self.target,b'old')):
            for name in (MAIN,HOST,'resources/app.asar','resources/data.json'):
                p=root/name;p.parent.mkdir(parents=True,exist_ok=True);p.write_bytes(value+name.encode())
        self.private=self.root/'profile-private';self.private.write_bytes(b'preserve user state')
        (self.target/'unrelated-user-file.txt').write_bytes(b'unrelated')
        self.plan=make_plan(self.source,self.target);self.plan_path=self.root/'plan.json';save(self.plan_path,self.plan)
        self.port=Ports();self.receipt=self.root/'receipt.json'
        self.deployment=Deployment(self.plan,digest(self.plan_path),self.receipt,self.port)
    def test_closed_install_fresh_health_and_private_state(self):
        self.assertEqual(self.deployment.apply()['phase'],'installed-unverified')
        self.assertEqual(inventory(self.source),{k:digest(self.target/k) for k in inventory(self.source)})
        self.assertEqual(self.private.read_bytes(),b'preserve user state')
        self.assertEqual((self.target/'unrelated-user-file.txt').read_bytes(),b'unrelated')
        self.assertEqual(self.deployment.complete()['phase'],'verified')
    def test_active_and_unknown_do_not_mutate(self):
        old=inventory(self.target)
        for state in (False,None):
            self.port.state=state
            with self.assertRaises(Deferred):self.deployment.apply()
            self.assertFalse(self.receipt.exists());self.assertEqual(inventory(self.target),old)
        self.assertEqual(self.port.scan_count,0)
    def test_new_owner_after_scan_is_refused(self):
        self.port.scan=lambda source:setattr(self.port,'state',False)
        with self.assertRaises(Deferred):self.deployment.apply()
        self.assertFalse(self.receipt.exists())
    def test_exact_plan_interruption_resume(self):
        self.port.fail_at=2
        with self.assertRaises(OSError):self.deployment.apply()
        self.assertEqual((self.target/MAIN).read_bytes(),SENTINEL)
        self.port.fail_at=None
        self.assertEqual(self.deployment.apply()['phase'],'installed-unverified')
        self.assertEqual(self.deployment.complete()['phase'],'verified')
    def test_changed_source_rejected(self):
        (self.source/'resources/app.asar').write_bytes(b'changed')
        with self.assertRaises(Deferred):load_plan(self.plan_path,digest(self.plan_path))
        with self.assertRaises(Deferred):self.deployment.apply()
    def test_edited_installed_file_not_adopted(self):
        (self.target/'resources/app.asar').write_bytes(b'user change')
        with self.assertRaises(Deferred):self.deployment.apply()
        self.assertFalse(self.receipt.exists())
    def test_unknown_receipt_or_temporary_not_deleted(self):
        save(self.receipt,{'phase':'staging','planSha256':'foreign'})
        with self.assertRaises(Deferred):self.deployment.apply()
        self.assertEqual(json.loads(self.receipt.read_bytes())['planSha256'],'foreign')
    def test_health_failure_never_claims_completion(self):
        self.deployment.apply();self.port.ok=False
        with self.assertRaises(Deferred):self.deployment.complete()
        self.assertEqual(json.loads(self.receipt.read_bytes())['phase'],'installed-unverified')
    def test_mutation_during_copy_stays_unlaunchable(self):
        self.port.change=lambda name:(self.source/name).write_bytes(b'changed')
        with self.assertRaises(Deferred):self.deployment.apply()
        self.assertEqual((self.target/MAIN).read_bytes(),SENTINEL)
    def test_tampered_manifest_hash_refused(self):
        with self.assertRaises(Deferred):load_plan(self.plan_path,'0'*64)

    def test_partial_resource_temp_resumes_only_source_prefix(self):
        self.deployment.write_receipt('staging')
        destination=self.target/'resources/app.asar'
        temp=destination.with_name(destination.name+'.pi-deploy.tmp')
        temp.write_bytes((self.source/'resources/app.asar').read_bytes()[:5])
        self.assertEqual(self.deployment.apply()['phase'],'installed-unverified')
        self.assertFalse(temp.exists())
    def test_foreign_resource_temp_is_preserved_and_refused(self):
        self.deployment.write_receipt('staging')
        destination=self.target/'resources/app.asar'
        temp=destination.with_name(destination.name+'.pi-deploy.tmp');temp.write_bytes(b'foreign')
        with self.assertRaises(Deferred):self.deployment.apply()
        self.assertEqual(temp.read_bytes(),b'foreign')
    def test_partial_executable_and_sentinel_writes_resume(self):
        old=(self.target/MAIN).read_bytes();new=(self.source/MAIN).read_bytes()
        examples=(new[:8],new[:8]+SENTINEL[8:],SENTINEL[:3]+old[3:])
        for partial in examples:
            with self.subTest(partial=partial):
                self.receipt.unlink(missing_ok=True)
                for name in self.plan['payload']:
                    (self.target/name).write_bytes(b'old'+name.encode())
                self.deployment.write_receipt('staging')
                (self.target/MAIN).write_bytes(partial)
                self.assertEqual(self.deployment.apply()['phase'],'installed-unverified')
                self.assertEqual(digest(self.target/MAIN),self.plan['payload'][MAIN])
    def test_interrupted_valid_receipt_temp_is_recovered(self):
        self.deployment.write_receipt('staging')
        temp=self.receipt.with_name(self.receipt.name+'.write.tmp')
        self.receipt.replace(temp)
        self.assertEqual(self.deployment.apply()['phase'],'installed-unverified')
        self.assertFalse(temp.exists())
    def test_receipt_temp_timestamp_difference_does_not_block(self):
        self.deployment.write_receipt('staging')
        temp=self.receipt.with_name(self.receipt.name+'.write.tmp')
        self.receipt.replace(temp)
        self.deployment.write_receipt('staging')
        self.assertEqual(json.loads(self.receipt.read_bytes())['phase'],'staging')

@unittest.skipUnless(os.name=='nt','Windows deny-sharing boundary')
class WindowsLockTests(unittest.TestCase):
    def test_loader_cannot_start_locked_entry(self):
        with tempfile.TemporaryDirectory(dir=os.environ.get('PI_SCRATCH_DIR')) as tmp:
            exe=Path(tmp)/'guard-fixture.exe';shutil.copy2(Path(os.environ['SystemRoot'])/'System32/cmd.exe',exe)
            windows=Windows()
            with windows.exclusive(exe):
                with self.assertRaises(OSError):subprocess.run([str(exe),'/c','exit 0'],creationflags=subprocess.CREATE_NO_WINDOW,check=True)
            result=subprocess.run([str(exe),'/c','exit 0'],creationflags=subprocess.CREATE_NO_WINDOW)
            self.assertEqual(result.returncode,0)
    def test_live_image_cannot_be_acquired_or_changed(self):
        with tempfile.TemporaryDirectory(dir=os.environ.get('PI_SCRATCH_DIR')) as tmp:
            exe=Path(tmp)/'guard-fixture.exe';shutil.copy2(Path(os.environ['SystemRoot'])/'System32/cmd.exe',exe)
            before=digest(exe)
            child=subprocess.Popen([str(exe),'/q','/k'],stdin=subprocess.PIPE,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,creationflags=subprocess.CREATE_NO_WINDOW)
            try:
                with self.assertRaises(OSError):
                    with Windows().exclusive(exe):pass
                self.assertEqual(digest(exe),before)
            finally:
                child.terminate();child.wait(timeout=5)
                child.stdin.close()

if __name__=='__main__':unittest.main()
