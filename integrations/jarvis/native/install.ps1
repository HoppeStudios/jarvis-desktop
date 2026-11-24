[CmdletBinding()]
param([ValidateSet('Inspect','Apply','Complete')][string]$Action='Inspect',[Parameter(Mandatory)][string]$PlanPath,[string]$HostPath,[string]$DataDir)
$ErrorActionPreference='Stop'
if($PSVersionTable.PSVersion.Major -lt 7){throw 'Use the existing pinned stable PowerShell 7.'}
. (Join-Path $PSScriptRoot 'migration.ps1')
$root=Assert-NativePath (Join-Path $env:LOCALAPPDATA 'JarvisWake');$source=Split-Path $PSScriptRoot -Parent
$PlanPath=Assert-NativePath $PlanPath
if(-not $env:PI_SCRATCH_DIR -or -not [IO.Directory]::Exists($env:PI_SCRATCH_DIR)){throw 'PI_SCRATCH_DIR must name an existing private session scratch directory.'}
. (Join-Path $PSScriptRoot 'windows-state.ps1')
$scratch=Assert-NativePath $env:PI_SCRATCH_DIR
if(-not $PlanPath.StartsWith($scratch+[IO.Path]::DirectorySeparatorChar,[StringComparison]::OrdinalIgnoreCase)){throw 'Migration plans must stay in private session scratch.'}
$planFingerprint=$null
$ports=@{
 registration={Get-NativeWindowsRegistration $root}
 snapshot={Get-NativeWindowsProcesses $root}
 scan={param($path)
  $null=Get-Command Start-MpScan -ErrorAction Stop
  $status=Get-MpComputerStatus -ErrorAction Stop
  if(-not $status.AntivirusEnabled -or -not $status.RealTimeProtectionEnabled){throw 'The required Defender protection is unavailable.'}
  $scanner=Join-Path $env:ProgramFiles 'Windows Defender\MpCmdRun.exe'
  $signature=Get-AuthenticodeSignature -LiteralPath $scanner -ErrorAction Stop
  if($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation'){throw 'The system Defender scanner identity is unverified.'}
  $start=[Diagnostics.ProcessStartInfo]::new($scanner);$start.UseShellExecute=$false;$start.CreateNoWindow=$true
  foreach($arg in @('-Scan','-ScanType','3','-File',$path,'-DisableRemediation')){$start.ArgumentList.Add($arg)}
  $scan=[Diagnostics.Process]::Start($start)
  try{if(-not $scan.WaitForExit(120000)){$scan.Kill();$scan.WaitForExit();throw 'Owned scan timed out; migration deferred.'};if($scan.ExitCode -ne 0){throw 'The exact source scan did not report a clean result.'}}finally{$scan.Dispose()}
 }
 planHash={$planFingerprint}
 launch={param($plan)
  & $plan.pwsh -STA -NoProfile -NonInteractive -File (Join-Path $root 'launch.ps1')
  if($LASTEXITCODE -ne 0){throw 'Native Desktop launch failed; no fallback is permitted.'}
 }
 health={param($plan)
  $deadline=[DateTime]::UtcNow.AddSeconds(20)
  do{
   try{
    $metadata=Read-NativeJson (Join-Path $HOME '.pi-desktop\mcp-control.json') 16384
    $snapshot=Get-NativeWindowsProcesses $root
    $owners=Get-NativeHealthOwners $snapshot $plan $metadata.pid
    $main=@($owners.main);$hostRows=@($owners.host)
    if($owners){
     $runtime=Read-NativeJson (Join-Path $root 'pi-runtime.json')
     $id=[guid]::NewGuid().ToString('N');$inputPath=Join-Path $env:PI_SCRATCH_DIR ($id+'.json');$outputPath=Join-Path $env:PI_SCRATCH_DIR ($id+'.result.json')
     try{
      [IO.File]::WriteAllText($inputPath,'{"operation":"status"}')
      $start=[Diagnostics.ProcessStartInfo]::new([string]$runtime.python);$start.UseShellExecute=$false;$start.CreateNoWindow=$true
      foreach($arg in @((Join-Path $root 'Pi\wake\desktop_control.py'),'--root',$root,'--request',$inputPath,'--result',$outputPath)){$start.ArgumentList.Add($arg)}
      $worker=[Diagnostics.Process]::Start($start)
      try{if(-not $worker.WaitForExit(5000)){$worker.Kill();$worker.WaitForExit();throw 'Owned read-only health worker timed out.'};if($worker.ExitCode -ne 0){throw 'Read-only health worker failed.'}}finally{$worker.Dispose()}
      $result=Read-NativeJson $outputPath 65536
      if($result.ok -and $result.result.nativeWake){
       $health=@{known=$true;desktopPath=$main[0].ExecutablePath;desktopPid=$main[0].ProcessId;hostPath=$hostRows[0].ExecutablePath;hostPid=$hostRows[0].ProcessId;hostParentPid=$hostRows[0].ParentProcessId;legacyCount=0;status=$result.result.nativeWake}
       Assert-NativeHealth $plan $health
       # Bind health to the same metadata owner and still-live exact processes.
       $fresh=Read-NativeJson (Join-Path $HOME '.pi-desktop\mcp-control.json') 16384
       $check=Get-CimInstance Win32_Process -Filter ('ProcessId='+$health.hostPid) -ErrorAction Stop
       if($fresh.pid -eq $metadata.pid -and $check.ExecutablePath -ieq $health.hostPath -and $check.ParentProcessId -eq $health.desktopPid -and $check.CreationDate -eq $hostRows[0].CreationDate){return $health}
      }
     }finally{Remove-Item -LiteralPath $inputPath,$outputPath -Force -ErrorAction SilentlyContinue}
    }
   }catch{# Bounded read-only retries; final failure never retires files or restarts Desktop.
   }
   Start-Sleep -Milliseconds 150
  }while([DateTime]::UtcNow -lt $deadline)
  throw 'Replacement health remained unknown. Preserve the incomplete migration for inspection.'
 }
}
# Serializes installers, not a claimed app maintenance lease. Active processes still defer.
$mutex=[Threading.Mutex]::new($false,'Local\JarvisNativeMigration');$held=$false
try{
 try{$held=$mutex.WaitOne(0)}catch [Threading.AbandonedMutexException]{$held=$true}
 if(-not $held){throw 'Another native migration is running.'}
 if($Action -eq 'Inspect'){
  if([IO.File]::Exists($PlanPath)){throw 'Do not overwrite a reviewed plan.'}
  . (Join-Path $source 'wake\powershell.ps1')
  $null=Get-JarvisPowerShell -SettingsPath (Join-Path $root 'settings.json')
  $plan=New-NativeMigrationPlan $root $source $HostPath $DataDir $ports
  Write-NativeJson $PlanPath $plan
  @{phase='inventory-only';plan=$PlanPath;installed=$false;requiresExternalReview=$true}|ConvertTo-Json -Compress
 }else{
  $planFingerprint=Get-NativeHash $PlanPath
  $plan=Read-NativeJson $PlanPath
  if((Get-NativeHash $PlanPath) -cne $planFingerprint){throw 'Reviewed plan changed while reading.'}
  if($plan.root -ine $root){throw 'Plan does not target the fixed existing installation.'}
  if($Action -eq 'Apply'){Invoke-NativeMigration $plan $source $ports|ConvertTo-Json -Depth 8 -Compress}
  else{Complete-NativeMigration $plan $source $ports|ConvertTo-Json -Depth 8 -Compress}
 }
}finally{if($held){$mutex.ReleaseMutex()};$mutex.Dispose()}
