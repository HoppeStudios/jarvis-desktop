"""Real PowerShell controller wiring with all scheduler mutations mocked."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
import unittest
from desktop_windows import Windows

HARNESS = r'''
$ErrorActionPreference='Stop'
$global:i=[Console]::In.ReadToEnd()|ConvertFrom-Json
$global:captured=$null;$global:started=$false
function Get-ScheduledTask { [CmdletBinding()]param([string]$TaskName)
 if($global:i.action -eq 'Status'){return [pscustomobject]@{State='Ready'}}
 return $null
}
function Get-ScheduledTaskInfo {param($TaskName) [pscustomobject]@{LastTaskResult=3221225786}}
function New-ScheduledTaskAction {param($Execute,$Argument,$WorkingDirectory) [pscustomobject]@{Execute=$Execute;Arguments=$Argument;WorkingDirectory=$WorkingDirectory}}
function New-ScheduledTaskPrincipal {param($UserId,$LogonType,$RunLevel) [pscustomobject]@{UserId=$UserId}}
function New-ScheduledTaskSettingsSet {param($MultipleInstances,$ExecutionTimeLimit,[switch]$AllowStartIfOnBatteries,[switch]$DontStopIfGoingOnBatteries) [pscustomobject]@{Fixture=$true}}
function New-ScheduledTask {param($Action,$Principal,$Settings,$Description) [pscustomobject]@{Action=$Action}}
function Register-ScheduledTask {param($TaskName,$InputObject) $global:captured=$InputObject.Action}
function Start-ScheduledTask {param($TaskName) $global:started=$true}
$params=@{Action=$i.action;Job=$i.job;ReviewedSha256=$i.hash}
if($i.kind -eq 'native'){$params.Runner=$i.exe}else{$params.Python=$i.exe}
if($i.action -eq 'Status'){
 & $i.controller @params
}else{
 $null=& $i.controller @params
 @{execute=$global:captured.Execute;arguments=$global:captured.Arguments;started=$global:started}|ConvertTo-Json -Compress
}
'''


@unittest.skipUnless(os.name == 'nt', 'Windows controller')
class TaskControllerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir=os.environ.get('PI_SCRATCH_DIR')); self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.controller = self.root/'task.ps1'
        shutil.copyfile(Path(__file__).with_name('task.ps1'), self.controller)
        for name in ('external_runner.py', 'desktop_package.py', 'desktop_windows.py', 'ReviewedDeployment.cs'):
            (self.root/name).write_text('fixture input, never executed')
        self.jobpath = self.root/'job.json'
        self.pwsh = Windows().pwsh
    @staticmethod
    def sha(path): return hashlib.sha256(path.read_bytes()).hexdigest()
    def invoke(self, kind, action='Register'):
        exe = Path(sys.executable)
        if kind == 'native':
            exe = self.root/'ReviewedDeployment.exe'
            data = bytearray(256); data[:2] = b'MZ'; struct.pack_into('<I',data,60,128)
            data[128:132] = b'PE\x00\x00'; struct.pack_into('<H',data,220,2); exe.write_bytes(data)
        paths = [exe, self.controller, *[self.root/n for n in ('external_runner.py','desktop_package.py','desktop_windows.py','ReviewedDeployment.cs')]]
        job = {'version': 1, 'pins': {str(p): self.sha(p) for p in paths}}
        self.jobpath.write_text(json.dumps(job)); value = self.sha(self.jobpath)
        result = subprocess.run([str(self.pwsh),'-NoProfile','-NonInteractive','-Command',HARNESS],
                                input=json.dumps({'controller':str(self.controller),'kind':kind,'action':action,
                                                  'job':str(self.jobpath),'hash':value,'exe':str(exe)}),
                                capture_output=True,text=True,timeout=20,creationflags=subprocess.CREATE_NO_WINDOW)
        self.assertEqual(result.returncode,0,result.stderr)
        return json.loads(result.stdout), str(exe), value
    def test_python_branch_executes_interpreter_not_associated_script(self):
        value, exe, review = self.invoke('python')
        self.assertEqual(value['execute'], exe)
        self.assertEqual(value['arguments'], f'"{self.root / "external_runner.py"}" --job "{self.jobpath}" --reviewed-sha256 {review}')
        self.assertTrue(value['started'])
    def test_native_branch_executes_gui_executable_with_native_arguments(self):
        value, exe, review = self.invoke('native')
        self.assertEqual(value['execute'], exe)
        self.assertEqual(value['arguments'], f'"{self.jobpath}" {review}')
        self.assertTrue(value['started'])
    def test_nonrunning_task_does_not_misreport_historical_waiting(self):
        status = self.jobpath.with_suffix('.status.json')
        status.write_text(json.dumps({'phase':'waiting','pid':123}))
        before = status.read_bytes()
        value, _, _ = self.invoke('python', 'Status')
        self.assertEqual(value['effectivePhase'],'interrupted')
        self.assertEqual(value['receipt']['phase'],'waiting')
        self.assertEqual(status.read_bytes(), before)


if __name__ == '__main__': unittest.main()
