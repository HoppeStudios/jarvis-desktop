"""Windows boundaries for closed-process package replacement. No quit/kill API."""
import contextlib
import ctypes
from ctypes import wintypes
import importlib.util
import json
import os
from pathlib import Path
import struct
import subprocess
from desktop_package import Deferred, safe

QUERY = r'''
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$rows=@(Get-CimInstance Win32_Process -ErrorAction Stop|Where-Object {$_.ProcessId -ne $PID}|ForEach-Object {
 @{pid=[long]$_.ProcessId;ppid=[long]$_.ParentProcessId;name=$_.Name;exe=$_.ExecutablePath;command=$_.CommandLine;
 created=$(if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToFileTimeUtc()}else{$null})}
})
@{processes=$rows}|ConvertTo-Json -Depth 6 -Compress
'''
SCAN = r'''
$ErrorActionPreference='Stop'
$i=[Console]::In.ReadToEnd()|ConvertFrom-Json
$scanner=Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe'
$s=Get-AuthenticodeSignature -LiteralPath $scanner
if($s.Status -ne 'Valid' -or $s.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation'){throw 'Scanner identity unknown'}
$state=Get-MpComputerStatus
if(-not $state.AntivirusEnabled -or -not $state.RealTimeProtectionEnabled){throw 'Defender unavailable'}
$p=Start-Process -FilePath $scanner -ArgumentList @('-Scan','-ScanType','3','-File',('"'+$i.path+'"'),'-DisableRemediation') -PassThru -WindowStyle Hidden
if(-not $p.WaitForExit(120000)){throw 'Scan not complete'}
if($p.ExitCode -ne 0){throw 'Scan did not confirm clean bytes'}
'''

def asar_version(path):
    with safe(path).open('rb') as f:
        first=f.read(8)
        if len(first)!=8: raise Deferred('ASAR header missing')
        _,length=struct.unpack('<II',first)
        if length<8 or length>16*1024*1024: raise Deferred('ASAR header bound')
        header=f.read(length)
        size=struct.unpack('<I',header[4:8])[0]
        data=json.loads(header[8:8+size])
        package=data['files']['package.json']
        count=int(package['size']);offset=int(package['offset'])
        if count>1024*1024 or offset<0: raise Deferred('Invalid package metadata')
        f.seek(8+length+offset)
        return json.loads(f.read(count))['version']

class Windows:
    def __init__(self):
        self.root=Path(os.environ['LOCALAPPDATA'])/'JarvisWake'
        self.pwsh=Path(json.loads((self.root/'settings.json').read_text(encoding='utf-8-sig'))['powershellPath'])
        if self.pwsh.name.lower()!='pwsh.exe' or not self.pwsh.is_file():
            raise Deferred('Pinned stable PowerShell unavailable')

    def ps(self, script, value=None, timeout=30):
        result=subprocess.run([str(self.pwsh),'-NoProfile','-NonInteractive','-Command',script],
                              input=json.dumps(value or {}),capture_output=True,text=True,timeout=timeout,
                              creationflags=subprocess.CREATE_NO_WINDOW)
        if result.returncode: raise Deferred('Read-only Windows boundary or exact scan failed')
        return result.stdout

    def snapshot(self):
        rows=json.loads(self.ps(QUERY))['processes']
        if not isinstance(rows,list): raise Deferred('Unknown process evidence')
        return rows

    def closed(self):
        for row in self.snapshot():
            name=(row.get('name') or '').lower()
            if name in ('pi-desktop.exe','pi-desktop-host-core.exe'):
                return False
            if name in ('python.exe','pythonw.exe','python3.13.exe','pythonw3.13.exe','pwsh.exe','powershell.exe','node.exe'):
                command=row.get('command')
                if not command: return None
                lower=command.lower()
                if str(self.root).lower() in lower or 'jarvis_phone' in lower or 'speech-adapter.ps1' in lower:
                    return False
        return True

    @contextlib.contextmanager
    def exclusive(self,path):
        # Deny read/write/delete sharing to both process creation and file writers.
        # A mapped executable cannot be acquired this way; no existing process dies.
        import msvcrt
        path=safe(path)
        before=path.stat()
        kernel=ctypes.WinDLL('kernel32',use_last_error=True)
        create=kernel.CreateFileW
        create.argtypes=[wintypes.LPCWSTR,wintypes.DWORD,wintypes.DWORD,wintypes.LPVOID,wintypes.DWORD,wintypes.DWORD,wintypes.HANDLE]
        create.restype=wintypes.HANDLE
        handle=create(str(path),0xC0000000,0,None,3,0x00200000,None)
        if handle==ctypes.c_void_p(-1).value:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            fd=msvcrt.open_osfhandle(handle,os.O_RDWR|os.O_BINARY)
        except BaseException:
            kernel.CloseHandle(handle);raise
        with os.fdopen(fd,'r+b',buffering=0) as f:
            opened=os.fstat(f.fileno())
            if (opened.st_dev,opened.st_ino)!=(before.st_dev,before.st_ino) or opened.st_nlink!=1:
                raise Deferred('Entry-point identity changed before lock')
            yield f

    def scan(self,source):
        self.ps(SCAN,{'path':str(safe(source))},timeout=135)

    def checkpoint(self,name):
        # Both installed executable handles stay deny-shared during this phase.
        # Resource paths are separately canonicalized before every replacement.
        pass

    def health(self,plan):
        before=self.snapshot()
        main=Path(plan['destination'])/'PI-Desktop.exe'
        host=Path(plan['destination'])/'resources/bin/pi-desktop-host-core.exe'
        def owners(rows):
            mains=[r for r in rows if r.get('exe') and Path(r['exe'])==main and r.get('name','').lower()=='pi-desktop.exe' and '--type=' not in (r.get('command') or '') and 'sidecar.js' not in (r.get('command') or '')]
            if len(mains)!=1 or not mains[0].get('created'): raise Deferred('Installed main generation unknown')
            hosts=[r for r in rows if r.get('exe') and Path(r['exe'])==host and r.get('ppid')==mains[0]['pid']]
            if len(hosts)!=1 or not hosts[0].get('created'): raise Deferred('Installed Host generation unknown')
            return mains[0],hosts[0]
        owner,native=owners(before)
        metadata=json.loads((Path.home()/'.pi-desktop/mcp-control.json').read_text(encoding='utf-8-sig'))
        if metadata.get('pid')!=owner['pid']: raise Deferred('Authenticated endpoint owner differs')
        worker=self.root/'Pi/wake/desktop_control.py'
        spec=importlib.util.spec_from_file_location('reviewed_desktop_health',worker)
        module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
        client=module.Client()
        try:
            health=client.invoke('app/health')
            voice=client.invoke('voice/status')
        finally: client.close()
        if not health.get('ok') or health.get('version')!=asar_version(Path(plan['source'])/'resources/app.asar'):
            raise Deferred('Installed version/Host response differs')
        wake=voice.get('nativeWake')
        validate_native_health(wake)
        fresh_metadata=json.loads((Path.home()/'.pi-desktop/mcp-control.json').read_text(encoding='utf-8-sig'))
        if fresh_metadata != metadata:
            raise Deferred('Authenticated endpoint changed during health')
        # Win32 creation dates are 100ns FILETIME ticks since 1601, not Unix ns.
        created_ns=(int(owner['created'])-116444736000000000)*100
        if created_ns <= plan['createdNs']:
            raise Deferred('Desktop generation predates the reviewed plan')
        fresh_owner,fresh_host=owners(self.snapshot())
        if (fresh_owner['pid'],fresh_owner['created'],fresh_host['pid'],fresh_host['created'])!=(owner['pid'],owner['created'],native['pid'],native['created']):
            raise Deferred('Installed process generation changed during health')
        return True


def validate_native_health(wake):
    import uuid
    if not isinstance(wake,dict):
        raise Deferred('Native Jarvis status unknown')
    try:
        uuid.UUID(wake['ownerId'])
    except (KeyError,ValueError,TypeError,AttributeError):
        raise Deferred('Native Jarvis owner unconfirmed') from None
    if type(wake.get('paused')) is not bool or type(wake.get('listening')) is not bool:
        raise Deferred('Native pause/listening state unknown')
    if wake.get('error') or wake['listening'] != (not wake['paused']):
        raise Deferred('Native Jarvis pause/listening health differs')
