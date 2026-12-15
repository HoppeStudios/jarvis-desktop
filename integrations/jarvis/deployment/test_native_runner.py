import ctypes
import struct
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest


@unittest.skipUnless(os.name == 'nt', 'Windows .NET runner')
class NativeRunnerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.build = tempfile.TemporaryDirectory(dir=os.environ.get('PI_SCRATCH_DIR'))
        cls.exe = Path(cls.build.name)/'ReviewedDeployment.exe'
        compiler = Path(os.environ['WINDIR'])/'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
        result = subprocess.run([str(compiler), '/nologo', '/target:winexe', '/optimize+',
                                 '/reference:System.Management.dll', '/reference:System.Runtime.Serialization.dll',
                                 '/out:'+str(cls.exe), str(Path(__file__).with_name('ReviewedDeployment.cs'))], capture_output=True)
        if result.returncode:
            cls.build.cleanup(); raise AssertionError(result.stdout.decode(errors='replace'))
        fixture = Path(cls.build.name)/'Fixture.cs'
        fixture.write_text('''using System; using System.IO; using System.Linq; using System.Management;
using System.Collections.Generic; using System.Runtime.Serialization.Json;
public static class Fixture {
 [System.Runtime.InteropServices.DllImport("kernel32.dll")] static extern bool GenerateConsoleCtrlEvent(uint kind,uint group);
 [System.Runtime.InteropServices.DllImport("kernel32.dll")] static extern bool SetConsoleCtrlHandler(IntPtr handler,bool add);
 public static int Main(string[] args) {
  if(args[0]=="interrupt-launcher") {
   var start=new System.Diagnostics.ProcessStartInfo(args[1],"\\\""+args[2]+"\\\" "+args[3]){UseShellExecute=false};
   using(var child=System.Diagnostics.Process.Start(start)) {
    var deadline=DateTime.UtcNow.AddSeconds(5);
    while(!File.Exists(Path.ChangeExtension(args[2],".status.json")) && DateTime.UtcNow<deadline) System.Threading.Thread.Sleep(20);
    SetConsoleCtrlHandler(IntPtr.Zero,false);
    if(!GenerateConsoleCtrlEvent(0,0)) return 31;
    System.Threading.Thread.Sleep(2000); return 32;
   }
  }
  if(args[0]=="fail") return 9;
  uint parent; using(var row=new ManagementObject("Win32_Process.Handle='"+System.Diagnostics.Process.GetCurrentProcess().Id+"'")) parent=(uint)row["ParentProcessId"];
  var value=new Dictionary<string,object>{{"argv",args.Skip(1).ToArray()},{"parent",parent}};
  using(var stream=File.Create(args[0])) new DataContractJsonSerializer(typeof(Dictionary<string,object>), new DataContractJsonSerializerSettings{UseSimpleDictionaryFormat=true,KnownTypes=new[]{typeof(string[])}}).WriteObject(stream,value);
  return 0;
 }
}''')
        cls.fixture = Path(cls.build.name)/'Fixture.exe'
        subprocess.run([str(compiler), '/nologo', '/target:exe', '/reference:System.Management.dll',
                        '/reference:System.Runtime.Serialization.dll', '/out:'+str(cls.fixture), str(fixture)], check=True, capture_output=True)
    @classmethod
    def tearDownClass(cls): cls.build.cleanup()
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=os.environ.get('PI_SCRATCH_DIR')); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name); self.path = self.root/'job.json'
        self.status = self.root/'job.status.json'; self.cancel = self.root/'job.cancel'
        self.output = self.root/'fixture-output.json'
        self.script = self.root/'pinned-input.txt'
        self.script.write_text('reviewed fixture input')
        self.job = {'version': 1, 'expiresNs': time.time_ns()+60*10**9,
                    'pins': {str(p): self.hash(p) for p in (self.fixture, self.exe, self.script)},
                    'steps': [{'argv': [str(self.fixture), str(self.output)], 'closed': False}]}
    @staticmethod
    def hash(path): return hashlib.sha256(Path(path).read_bytes()).hexdigest()
    def start(self, reviewed=None):
        self.path.write_text(json.dumps(self.job))
        return subprocess.Popen([str(self.exe), str(self.path), reviewed or self.hash(self.path)],
                                creationflags=subprocess.CREATE_NO_WINDOW)
    def wait_phase(self, phase):
        for _ in range(100):
            try:
                value = json.loads(self.status.read_bytes())
                if value['phase'] == phase: return value
            except (OSError, ValueError): pass
            time.sleep(.05)
        self.fail('Phase not observed: '+phase)
    def test_actual_execution_preserves_arguments_and_native_parent(self):
        args = ['', 'space value', 'quote"value', 'trail\\', 'mix\\"value', '& no shell | %PATH%', 'český text']
        self.job['steps'][0]['argv'] += args
        child = self.start(); self.assertEqual(child.wait(10), 0)
        value = json.loads(self.output.read_bytes()); self.assertEqual(value['argv'], args)
        self.assertEqual(value['parent'], child.pid)
        self.assertEqual(self.wait_phase('completed')['step'], 1)
    def test_runner_has_gui_subsystem_not_a_console(self):
        data = self.exe.read_bytes()
        pe = struct.unpack_from('<I', data, 60)[0]
        self.assertEqual(data[pe:pe+4], b'PE\x00\x00')
        self.assertEqual(struct.unpack_from('<H', data, pe+92)[0], 2)
    def test_runner_survives_its_own_launcher_console_interrupt(self):
        self.job['steps'][0]['closed'] = True
        self.path.write_text(json.dumps(self.job))
        startup = subprocess.STARTUPINFO()
        startup.dwFlags = subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = 0
        launcher = subprocess.Popen([str(self.fixture), 'interrupt-launcher', str(self.exe),
                                     str(self.path), self.hash(self.path)],
                                    creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=startup)
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_bool, ctypes.c_uint32]
        kernel.OpenProcess.restype = ctypes.c_void_p
        kernel.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
        kernel.WaitForSingleObject.restype = ctypes.c_uint32
        kernel.CloseHandle.argtypes = [ctypes.c_void_p]
        handle = None
        try:
            status = self.wait_phase('waiting')
            handle = kernel.OpenProcess(0x00100000, False, status['pid'])
            self.assertTrue(handle)
            self.assertEqual(launcher.wait(10) & 0xffffffff, 0xc000013a)
            self.assertEqual(kernel.WaitForSingleObject(handle, 0), 258)
            self.assertFalse(self.output.exists())
        finally:
            self.cancel.touch()
            if handle:
                try:
                    self.assertEqual(kernel.WaitForSingleObject(handle, 10000), 0)
                finally:
                    kernel.CloseHandle(handle)
            launcher.wait(10)
        self.wait_phase('cancelled')

    def test_changed_review_hash_never_executes(self):
        child = self.start('0'*64); self.assertEqual(child.wait(10), 3)
        self.assertFalse(self.output.exists())
    def test_changed_pin_never_executes(self):
        self.script.write_text('raise Exception("not reviewed")')
        child = self.start(); self.assertEqual(child.wait(10), 3)
        self.assertFalse(self.output.exists())
    def test_active_desktop_wait_and_cooperative_cancel(self):
        self.job['steps'][0]['closed'] = True
        child = self.start()
        try:
            self.wait_phase('waiting'); time.sleep(.4)
            self.assertIsNone(child.poll()); self.assertFalse(self.output.exists())
        finally:
            self.cancel.touch(); child.wait(10)
        self.assertEqual(child.returncode, 2); self.wait_phase('cancelled')
    def test_duplicate_and_replay_do_not_overwrite_outcome(self):
        self.job['steps'][0]['closed'] = True
        child = self.start()
        try:
            self.wait_phase('waiting'); old = self.status.read_bytes()
            second = self.start(); self.assertEqual(second.wait(10), 3)
            self.assertEqual(self.status.read_bytes(), old)
        finally:
            self.cancel.touch(); child.wait(10)
        old = self.status.read_bytes(); third = self.start(); self.assertEqual(third.wait(10), 2)
        self.assertEqual(self.status.read_bytes(), old)
    def test_failed_step_does_not_execute_next(self):
        self.job['steps'].insert(0, {'argv': [str(self.fixture), 'fail'], 'closed': False})
        child = self.start(); self.assertEqual(child.wait(10), 2)
        self.wait_phase('failed'); self.assertFalse(self.output.exists())
    def test_expired_job_never_executes(self):
        self.job['expiresNs'] = time.time_ns()-1
        child = self.start(); self.assertEqual(child.wait(10), 3)
        self.assertFalse(self.output.exists())
    def test_existing_temporary_receipt_is_not_replayed(self):
        self.status.with_name(self.status.name+'.write.tmp').write_text('interrupted')
        child = self.start(); self.assertEqual(child.wait(10), 2)
        self.assertFalse(self.output.exists())


if __name__ == '__main__': unittest.main()
