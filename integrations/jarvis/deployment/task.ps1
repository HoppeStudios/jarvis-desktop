[CmdletBinding()]
param(
 [ValidateSet('Register','Status','Cancel','Remove')][string]$Action='Status',
 [Parameter(Mandatory)][string]$Job,
 [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{64}$')][string]$ReviewedSha256,
 [string]$Python,
 [string]$Runner
)
$ErrorActionPreference='Stop'
$Job=[IO.Path]::GetFullPath($Job)
if(-not [IO.File]::Exists($Job)){throw 'Existing reviewed job required.'}
if((Get-FileHash -LiteralPath $Job -Algorithm SHA256).Hash.ToLowerInvariant() -cne $ReviewedSha256){throw 'Job review hash mismatch.'}
$name='Pi-ReviewedDeployment-'+$ReviewedSha256.Substring(0,16)
$status=[IO.Path]::ChangeExtension($Job,'.status.json')
$cancel=[IO.Path]::ChangeExtension($Job,'.cancel')
$task=Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
switch($Action){
 'Register'{
  if($task -or [IO.File]::Exists($status) -or [IO.File]::Exists($cancel)){throw 'Do not replay an existing deployment job.'}
  $config=Get-Content -LiteralPath $Job -Raw|ConvertFrom-Json
  if($Runner){
   if([IO.Path]::GetFileName($Runner) -cne 'ReviewedDeployment.exe'){throw 'Exact reviewed native runner identity required.'}
   $inputs=@($Runner,(Join-Path $PSScriptRoot 'ReviewedDeployment.cs'),$PSCommandPath)
   $bytes=[IO.File]::ReadAllBytes($Runner)
   if($bytes.Length -lt 64){throw 'Invalid native runner.'}
   $pe=[BitConverter]::ToInt32($bytes,60)
   if($pe -lt 64 -or $pe+94 -gt $bytes.Length -or [BitConverter]::ToUInt32($bytes,$pe) -ne 17744 -or [BitConverter]::ToUInt16($bytes,$pe+92) -ne 2){throw 'Native runner must use the Windows GUI subsystem, not a console.'}
  }else{
   $pythonRunnerScript=Join-Path $PSScriptRoot 'external_runner.py'
   $inputs=@($Python,$pythonRunnerScript,(Join-Path $PSScriptRoot 'desktop_package.py'),(Join-Path $PSScriptRoot 'desktop_windows.py'))
  }
  foreach($path in $inputs){
   if(-not $path -or -not [IO.Path]::IsPathRooted($path) -or $path.Contains('"') -or -not [IO.File]::Exists($path)){throw 'Exact absolute runtime inputs required.'}
   $pin=$config.pins.PSObject.Properties[$path]
   if(-not $pin -or (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() -cne $pin.Value){throw 'Runtime input is not pinned to reviewed bytes.'}
  }
  if($Job.Contains('"')){throw 'Invalid job path.'}
  if($Runner){
   $arguments='"'+$Job+'" '+$ReviewedSha256
   $exec=New-ScheduledTaskAction -Execute $Runner -Argument $arguments -WorkingDirectory $PSScriptRoot
  }else{
   $arguments='"'+$pythonRunnerScript+'" --job "'+$Job+'" --reviewed-sha256 '+$ReviewedSha256
   $exec=New-ScheduledTaskAction -Execute $Python -Argument $arguments -WorkingDirectory $PSScriptRoot
  }
  $user=[Security.Principal.WindowsIdentity]::GetCurrent().Name
  $principal=New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
  # No triggers, restart, elevation, force-stop or automatic timeout of mutations.
  $settings=New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $definition=New-ScheduledTask -Action $exec -Principal $principal -Settings $settings -Description 'One-shot reviewed deployment. Waits for closed processes; cancellation uses the private job.cancel file.'
  $null=Register-ScheduledTask -TaskName $name -InputObject $definition
  Start-ScheduledTask -TaskName $name
  @{task=$name;state='started';automaticQuit=$false}|ConvertTo-Json -Compress
 }
 'Status'{
  $info=if($task){Get-ScheduledTaskInfo -TaskName $name}else{$null}
  $receipt=if([IO.File]::Exists($status)){Get-Content -LiteralPath $status -Raw|ConvertFrom-Json}else{$null}
  $effective=if($receipt){[string]$receipt.phase}else{'not-started'}
  if(((-not $task) -or $task.State -ne 'Running') -and $effective -in @('waiting','running')){$effective='interrupted'}
  @{task=$name;state=$(if($task){[string]$task.State}else{'absent'});effectivePhase=$effective;lastResult=$info.LastTaskResult;receipt=$receipt}|ConvertTo-Json -Depth 6 -Compress
 }
 'Cancel'{
  # Cooperative only: do not interrupt an in-flight replacement or call.
  if(-not [IO.File]::Exists($cancel)){
   $stream=[IO.File]::Open($cancel,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::Read)
   $stream.Dispose()
  }
  @{task=$name;state='cancellation-requested';forceStop=$false}|ConvertTo-Json -Compress
 }
 'Remove'{
  if($task -and $task.State -eq 'Running'){throw 'Wait for cooperative cancellation/completion before unregistering.'}
  if($task){Unregister-ScheduledTask -TaskName $name -Confirm:$false}
  @{task=$name;state='unregistered';receiptsPreserved=$true}|ConvertTo-Json -Compress
 }
}
