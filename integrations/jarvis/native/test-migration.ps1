param([Parameter(Mandatory)][string]$Case,[Parameter(Mandatory)][string]$Fixture,[Parameter(Mandatory)][string]$Source)
$ErrorActionPreference='Stop'
. (Join-Path $Source 'native\migration.ps1')
function Ensure([bool]$Value,[string]$Message){if(-not $Value){throw ('ASSERT: '+$Message)}}
function Put([string]$Path,[string]$Text){[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))|Out-Null;[IO.File]::WriteAllText($Path,$Text)}
function Refused([scriptblock]$Action,[string]$Pattern){$caught=$null;try{& $Action|Out-Null}catch{$caught=$_.Exception.Message};Ensure ([bool]$caught) 'expected refusal';Ensure ($caught -match $Pattern) ('unexpected refusal: '+$caught)}
$root=Join-Path $Fixture 'JarvisWake';$sourceCopy=Join-Path $Fixture 'source';$profile=Join-Path $Fixture 'profile';[IO.Directory]::CreateDirectory($profile)|Out-Null
$desktop=Join-Path $Fixture 'bin\PI-Desktop.exe';$hostExe=Join-Path $Fixture 'bin\pi-desktop-host-core.exe';$pwshExe=Join-Path $Fixture 'bin\pwsh.exe'
foreach($path in @($desktop,$hostExe,$pwshExe)){Put $path 'fixture binary - never execute'}
foreach($relative in (Get-NativePayload).Values){$destination=Join-Path $sourceCopy $relative;[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))|Out-Null;[IO.File]::Copy((Join-Path $Source $relative),$destination,$true)}
foreach($name in @((Get-NativePayload).Keys)+@(Get-NativeRetirable)){Put (Join-Path $root $name) ('old fixture '+$name)}
Write-NativeJson (Join-Path $root 'settings.json') @{powershellPath=$pwshExe;wakePhrases=@('Hey Jarvis')}
Write-NativeJson (Join-Path $root 'pi-runtime.json') @{backend='pi-desktop';desktopExecutable=$desktop;python='preserved-pinned-python';importDirectory='preserved-import'}
$paused=$Case -ne 'success-listening'
[IO.Directory]::CreateDirectory((Join-Path $root 'data'))|Out-Null
Write-NativeJson (Join-Path $root 'data\pi-state.json') @{paused=$paused;intentId=[guid]::NewGuid().ToString();intentSequence=42;lastInvitation=1234}
Put (Join-Path $root 'inbox-runtime.json') '{"node":"preserved"}';Put (Join-Path $root 'Inbox\cli.mjs') 'preserved queue';Put (Join-Path $root 'data\queue-sentinel') 'never change';Put (Join-Path $profile 'database-sentinel') 'existing profile'
$registration=[ordered]@{target=$pwshExe;arguments=('-STA -NoProfile -NonInteractive -WindowStyle Hidden -File "'+(Join-Path $root 'launch.ps1')+'"');workingDirectory=$root;hash=('a'*64);conflicts=0}
$script:snapshots=0;$script:launches=0;$script:healthCalls=0;$script:scans=0;$script:badHealth=$false;$script:interrupt=$false;$script:changedDuringHealth=$false;$script:retirementFault=$false;$script:preMarkerFault=$false
$id=[guid]::NewGuid().ToString();$planPath=Join-Path $Fixture 'reviewed-plan.json'
$ports=@{
 registration={$registration}
 snapshot={$script:snapshots++;if($script:preMarkerFault -and $script:snapshots -eq (3+(Get-NativePayload).Count)){[IO.Directory]::CreateDirectory((Join-Path $root 'native-owner.json'))|Out-Null};if($script:interrupt -and $script:snapshots -eq 4){throw 'fixture interrupted staging'};@{known=($Case -ne 'unknown');desktop=$(if($Case -eq 'busy-desktop'){@(123)}else{@()});host=$(if($Case -eq 'busy-host'){@(456)}else{@()});legacy=$(if($Case -eq 'busy-legacy'){@(789)}else{@()})}}
 scan={param($path)$script:scans++;if($Case -eq 'scan-failed'){throw 'fixture scan refused'}}
 planHash={Get-NativeHash $planPath}
 launch={param($plan)$script:launches++;Ensure ([IO.File]::Exists((Join-Path $root 'native-owner.json'))) 'marker precedes launch';foreach($name in (Get-NativeRetirable)){Ensure ([IO.File]::Exists((Join-Path $root $name))) 'retirement cannot precede health'};Ensure ((Get-NativeHash (Join-Path $root 'wake.ps1')) -eq $plan.payload['wake.ps1']) 'legacy start is blocked before launch'}
 health={param($plan)$script:healthCalls++
  if($Case -eq 'late-edit' -and -not $script:changedDuringHealth){Put (Join-Path $root 'Pi\wake\invitation.ps1') 'concurrent edit';$script:changedDuringHealth=$true}
  @{known=(-not ($script:badHealth -or ($script:retirementFault -and $script:healthCalls -eq 3)));desktopPath=$desktop;desktopPid=120;hostPath=$hostExe;hostPid=121;hostParentPid=$(if($Case -eq 'foreign-parent'){999}else{120});legacyCount=0;status=@{ownerId=$(if($Case -eq 'generation-changed' -and $script:healthCalls -gt 1){[guid]::NewGuid().ToString()}else{$id});paused=$paused;listening=(-not $paused);error=$null}}
 }
}
$plan=New-NativeMigrationPlan $root $sourceCopy $hostExe $profile $ports
Write-NativeJson $planPath $plan
# Exercise serialized plan, not only an in-memory object.
$plan=Read-NativeJson $planPath
$preserved=@{};foreach($name in (Get-NativePreserved)){$preserved[$name]=Get-NativeHash (Join-Path $root $name)}
$initialLaunch=Get-NativeHash (Join-Path $root 'launch.ps1')
switch($Case){
 'registration-conflict' {$registration.conflicts=1;Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'Startup registration changed'}
 'generation-changed' {Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'generation changed';foreach($name in (Get-NativeRetirable)){Ensure ([IO.File]::Exists((Join-Path $root $name))) 'no retirement across generations'}}
 'retirement-retry' {$script:retirementFault=$true;Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'health/ownership/pause';$script:retirementFault=$false;$receipt=Complete-NativeMigration $plan $sourceCopy $ports;Ensure ($receipt.phase -eq 'verified') 'exact receipt resumes partial retirement'}
 'legacy-refused' {Put (Join-Path $root 'native-migration.json') '{}';Refused {& (Join-Path $Source 'wake\wake.ps1') -RootPath $root} 'Native migration owns';Refused {& (Join-Path $Source 'wake\install.ps1') -RootPath $root} 'Native migration owns'}
 'plan-outside-scratch' {$env:LOCALAPPDATA=$Fixture;$env:PI_SCRATCH_DIR=Join-Path $Fixture 'plans';[IO.Directory]::CreateDirectory($env:PI_SCRATCH_DIR)|Out-Null;Refused {& (Join-Path $Source 'native\install.ps1') -PlanPath (Join-Path $root 'native-owner.json') -HostPath $hostExe -DataDir $profile} 'plans must stay';Ensure (-not [IO.File]::Exists((Join-Path $root 'native-owner.json'))) 'inspection cannot create activation marker'}
 {$_ -like 'process-*'} {
  . (Join-Path $Source 'native\windows-state.ps1')
  $script:osRows=@(
   [pscustomobject]@{Name='PI-Desktop.exe';ProcessId=120;ParentProcessId=1;ExecutablePath=$desktop;CommandLine='fixture desktop';CreationDate='generation-a'},
   [pscustomobject]@{Name='pi-desktop-host-core.exe';ProcessId=121;ParentProcessId=120;ExecutablePath=$hostExe;CommandLine='fixture host';CreationDate='generation-b'},
   [pscustomobject]@{Name='pwsh.exe';ProcessId=122;ParentProcessId=121;ExecutablePath=$pwshExe;CommandLine=($pwshExe+' -NoProfile -NonInteractive -File "'+(Join-Path $root 'Pi\native\speech-adapter.ps1')+'" -ParentPid 121');CreationDate='generation-c'}
  )
  function Get-CimInstance {param($ClassName)$script:osRows}
  switch($Case){
   'process-owned-adapter' {$owners=Get-NativeHealthOwners (Get-NativeWindowsProcesses $root) $plan 120;Ensure ($owners.host.ProcessId -eq 121) 'exact owned adapter accepted'}
   'process-unknown' {$script:osRows[2].CommandLine=$null;Ensure (-not (Get-NativeWindowsProcesses $root).known) 'unknown inventory fails closed'}
   'process-wrong-parent' {$script:osRows[2].ParentProcessId=999;Refused {Get-NativeHealthOwners (Get-NativeWindowsProcesses $root) $plan 120} 'unowned worker'}
   'process-wrong-script' {$script:osRows[2].CommandLine=$script:osRows[2].CommandLine.Replace('speech-adapter.ps1','speech-adapter.ps1.evil');Refused {Get-NativeHealthOwners (Get-NativeWindowsProcesses $root) $plan 120} 'unowned worker'}
   'process-duplicate-host' {$script:osRows+= $script:osRows[1];Refused {Get-NativeHealthOwners (Get-NativeWindowsProcesses $root) $plan 120} 'ambiguous'}
   'process-phone-worker' {$script:osRows+=[pscustomobject]@{Name='pythonw.exe';ProcessId=123;ParentProcessId=1;ExecutablePath='C:\fixture\pythonw.exe';CommandLine='pythonw.exe -m jarvis_phone --root C:\fixture serve';CreationDate='generation-d'};Refused {Get-NativeHealthOwners (Get-NativeWindowsProcesses $root) $plan 120} 'unowned worker'}
  }
 }
 'pre-marker-retry' {$script:preMarkerFault=$true;Refused {Invoke-NativeMigration $plan $sourceCopy $ports} '.';Ensure ((Read-NativeJson (Join-Path $root 'native-migration.json')).phase -eq 'awaiting-health') 'health phase saved before interrupted marker';[IO.Directory]::Delete((Join-Path $root 'native-owner.json'));$script:preMarkerFault=$false;$receipt=Invoke-NativeMigration $plan $sourceCopy $ports;Ensure ($receipt.phase -eq 'verified' -and $script:launches -eq 1) 'exact pre-marker recovery'}
 'reparse-refused' {$real=Join-Path $Fixture 'moved-pi';[IO.Directory]::Move((Join-Path $root 'Pi'),$real);$null=New-Item -ItemType Junction -Path (Join-Path $root 'Pi') -Target $real;Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'reparse points'}
 'unowned-temp' {$temp=Join-Path $root 'launch.ps1.native.tmp';Put $temp 'unowned interrupted file';Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'Unowned interrupted';Ensure ([IO.File]::ReadAllText($temp) -eq 'unowned interrupted file') 'unowned temporary file preserved'}
 'inspect' {Ensure ($script:scans -eq 0 -and $script:launches -eq 0) 'inspection is read only';Ensure ((Get-NativeHash (Join-Path $root 'launch.ps1')) -eq $initialLaunch) 'inspection preserved launcher'}
 {$_ -in @('busy-desktop','busy-host','busy-legacy','unknown')} {Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'active or unknown';Ensure ($script:scans -eq 0) 'busy refusal before scan'}
 'registration-changed' {$registration.hash='b'*64;Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'Startup registration changed'}
 'local-edit' {Put (Join-Path $root 'Pi\wake\commands.ps1') 'user edit';Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'owned file changed'}
 'source-edit' {Put (Join-Path $sourceCopy 'native\speech-adapter.ps1') 'source edit';Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'source payload changed'}
 'settings-changed' {Put (Join-Path $root 'settings.json') '{}';Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'Preserved settings'}
 'binary-changed' {Put $hostExe 'new binary';Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'runtime binary changed'}
 'null-source-hash' {$plan.payload['Pi/native/speech-adapter.ps1']=$null;Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'Invalid migration hash'}
 'scan-failed' {Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'scan refused';Ensure ((Get-NativeHash (Join-Path $root 'launch.ps1')) -eq $initialLaunch) 'failed scan cannot stage'}
 'marker-collision' {Put (Join-Path $root 'native-owner.json') '{}';Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'Existing activation'}
 'health-failed' {$script:badHealth=$true;Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'health/ownership/pause';Ensure ((Read-NativeJson (Join-Path $root 'native-migration.json')).phase -eq 'awaiting-health') 'unverified receipt retained';foreach($name in (Get-NativeRetirable)){Ensure ([IO.File]::Exists((Join-Path $root $name))) 'no retirement without health'}}
 'confirm-after-failure' {$script:badHealth=$true;Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'health/ownership/pause';$script:badHealth=$false;$receipt=Complete-NativeMigration $plan $sourceCopy $ports;Ensure ($receipt.phase -eq 'verified' -and $script:launches -eq 1) 'confirmation does not restart'}
 'staging-retry' {$script:interrupt=$true;Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'interrupted staging';Ensure (-not [IO.File]::Exists((Join-Path $root 'native-owner.json'))) 'partial staging cannot activate';$script:interrupt=$false;$receipt=Invoke-NativeMigration $plan $sourceCopy $ports;Ensure ($receipt.phase -eq 'verified' -and $script:launches -eq 1) 'exact partial staging resumes'}
 'late-edit' {Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'owned file changed';Ensure ([IO.File]::ReadAllText((Join-Path $root 'Pi\wake\invitation.ps1')) -eq 'concurrent edit') 'late edit preserved';Ensure ([IO.File]::Exists((Join-Path $root 'Pi\wake\settings-form.cs'))) 'no retirement after concurrent edit'}
 'foreign-parent' {Refused {Invoke-NativeMigration $plan $sourceCopy $ports} 'health/ownership/pause'}
 {$_ -in @('success-paused','success-listening')} {
  $receipt=Invoke-NativeMigration $plan $sourceCopy $ports;Ensure ($receipt.phase -eq 'verified') 'replacement verified';Ensure ($script:launches -eq 1 -and $script:scans -eq 1) 'single launch and scan';Ensure ($script:healthCalls -ge 3) 'fresh health before retirement'
  $marker=Read-NativeJson (Join-Path $root 'native-owner.json');Ensure ($marker.dataDir -eq $profile -and $marker.hostPath -eq $hostExe) 'exact profile binding'
  foreach($name in (Get-NativeRetirable)){Ensure (-not [IO.File]::Exists((Join-Path $root $name))) 'approved legacy retired'}
  foreach($name in (Get-NativePayload).Keys){Ensure ((Get-NativeHash (Join-Path $root $name)) -eq $plan.payload[$name]) 'installed hash exact'}
 }
 default {throw 'Unknown fixture case.'}
}
if($Case -notin @('settings-changed')){foreach($name in (Get-NativePreserved)){Ensure ((Get-NativeHash (Join-Path $root $name)) -eq $preserved[$name]) ('preserved '+$name)}}
Ensure ([IO.File]::ReadAllText((Join-Path $profile 'database-sentinel')) -eq 'existing profile') 'profile untouched'
Ensure ([IO.File]::ReadAllText((Join-Path $root 'data\queue-sentinel')) -eq 'never change') 'queue untouched'
Ensure (@(Get-ChildItem -LiteralPath $root -Recurse -Filter '*.bak').Count -eq 0) 'no backup installation'
@{case=$Case;passed=$true;launches=$script:launches;healthCalls=$script:healthCalls}|ConvertTo-Json -Compress
