# Source-only migration primitives. Production OS ports are fixed in install.ps1.
Set-StrictMode -Version Latest
function Get-NativeHash([string]$Path) {
 if(-not [IO.File]::Exists($Path)){return $null}
 $stream=[IO.File]::OpenRead($Path);$sha=[Security.Cryptography.SHA256]::Create()
 try{return [Convert]::ToHexString($sha.ComputeHash($stream)).ToLowerInvariant()}finally{$stream.Dispose();$sha.Dispose()}
}
function Assert-NativePath([string]$Path) {
 if(-not [IO.Path]::IsPathFullyQualified($Path)){throw 'Migration requires absolute paths.'}
 $full=[IO.Path]::GetFullPath($Path);$current=$full
 while($current){
  if(Test-Path -LiteralPath $current){if((Get-Item -LiteralPath $current -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){throw 'Migration refuses reparse points.'}}
  $parent=[IO.Path]::GetDirectoryName($current);if($parent -eq $current){break};$current=$parent
 }
 return $full
}
function Get-NativePayload {
 return [ordered]@{
  'launch.ps1'='native/launch.ps1';'wake.ps1'='native/retired-wake.ps1';'control.ps1'='native/control.ps1'
  'Pi/native/speech-adapter.ps1'='native/speech-adapter.ps1';'Pi/native/adapter-stdio.cs'='native/adapter-stdio.cs';'Pi/native/speech-device.ps1'='native/speech-device.ps1'
  'Pi/wake/commands.ps1'='wake/commands.ps1';'Pi/wake/configuration.ps1'='wake/configuration.ps1';'Pi/wake/presence.cs'='wake/presence.cs'
  'Pi/wake/settings.ps1'='native/settings.ps1';'Pi/wake/open-settings.ps1'='wake/open-settings.ps1'
  'Pi/wake/desktop-launch.ps1'='wake/desktop-launch.ps1';'Pi/wake/desktop_control.py'='wake/desktop_control.py';'Pi/mcp/stdio.py'='mcp/stdio.py'
 }
}
function Get-NativeRetirable {return @('Pi/wake/invitation.ps1','Pi/wake/settings-form.cs')}
function Get-NativePreserved {return @('settings.json','data/pi-state.json','pi-runtime.json','inbox-runtime.json','Inbox/cli.mjs')}
function Read-NativeJson([string]$Path,[int]$Limit=131072) {
 if((Get-Item -LiteralPath $Path).Length -gt $Limit){throw 'Migration metadata exceeds its bound.'}
 return [IO.File]::ReadAllText($Path)|ConvertFrom-Json -AsHashtable -ErrorAction Stop
}
function Write-NativeJson([string]$Path,$Value) {
 $temp=$Path+'.'+[guid]::NewGuid().ToString('N')+'.tmp'
 try{[IO.File]::WriteAllText($temp,($Value|ConvertTo-Json -Depth 12 -Compress),[Text.UTF8Encoding]::new($false));[IO.File]::Move($temp,$Path,$true)}
 finally{if([IO.File]::Exists($temp)){[IO.File]::Delete($temp)}}
}
function Assert-NativeIdle($Snapshot) {
 if($Snapshot.known -cne $true -or @($Snapshot.desktop).Count -or @($Snapshot.host).Count -or @($Snapshot.legacy).Count){throw 'Migration deferred: Desktop, Host or legacy activity is active or unknown.'}
}
function Assert-NativeRegistration($Registration,[string]$Root,[string]$Pwsh) {
 $expected='-STA -NoProfile -NonInteractive -WindowStyle Hidden -File "'+(Join-Path $Root 'launch.ps1')+'"'
 if($Registration.conflicts -ne 0 -or $Registration.target -ine $Pwsh -or $Registration.arguments -cne $expected -or $Registration.workingDirectory -ine $Root){throw 'Migration deferred: existing Startup identity is not the reviewed Jarvis launcher.'}
}
function New-NativeMigrationPlan([string]$Root,[string]$Source,[string]$HostPath,[string]$DataDir,$Port) {
 $Root=Assert-NativePath $Root;$Source=Assert-NativePath $Source;$HostPath=Assert-NativePath $HostPath;$DataDir=Assert-NativePath $DataDir
 if([IO.File]::Exists((Join-Path $Root 'native-owner.json')) -or [IO.File]::Exists((Join-Path $Root 'native-migration.json'))){throw 'An activation or incomplete migration already exists; inspect it instead of adopting it.'}
 $settings=Read-NativeJson (Join-Path $Root 'settings.json');$runtime=Read-NativeJson (Join-Path $Root 'pi-runtime.json');$state=Read-NativeJson (Join-Path $Root 'data/pi-state.json')
 if($runtime.backend -cne 'pi-desktop' -or $state.paused -isnot [bool] -or $state.intentSequence -isnot [long] -and $state.intentSequence -isnot [int] -or $state.intentSequence -lt 0 -or ($state.lastInvitation -isnot [long] -and $state.lastInvitation -isnot [int]) -or $state.lastInvitation -lt 0){throw 'Migration requires known Pi runtime and persistent intent/pause evidence.'}
 $id=[guid]::Empty;if(-not [guid]::TryParse([string]$state.intentId,[ref]$id)){throw 'Invalid persistent intent identity.'}
 $pwsh=Assert-NativePath ([string]$settings.powershellPath);$desktop=Assert-NativePath ([string]$runtime.desktopExecutable)
 if([IO.Path]::GetFileName($pwsh) -ine 'pwsh.exe' -or [IO.Path]::GetFileName($desktop) -ine 'PI-Desktop.exe' -or [IO.Path]::GetFileName($HostPath) -ine 'pi-desktop-host-core.exe'){throw 'Migration requires exact pinned runtime identities.'}
 if(-not [IO.Directory]::Exists($DataDir)){throw 'Existing Host profile is required.'}
 $registration=& $Port.registration;Assert-NativeRegistration $registration $Root $pwsh
 $existing=[ordered]@{};$payload=[ordered]@{};$preserved=[ordered]@{};$binaries=[ordered]@{}
 foreach($name in (Get-NativePayload).Keys){$path=Assert-NativePath (Join-Path $Root $name);$existing[$name]=Get-NativeHash $path;$payload[$name]=Get-NativeHash (Assert-NativePath (Join-Path $Source (Get-NativePayload)[$name]));if(-not $payload[$name]){throw 'Native payload is incomplete.'}}
 foreach($name in (Get-NativeRetirable)){$existing[$name]=Get-NativeHash (Assert-NativePath (Join-Path $Root $name))}
 foreach($name in (Get-NativePreserved)){$preserved[$name]=Get-NativeHash (Assert-NativePath (Join-Path $Root $name));if(-not $preserved[$name]){throw 'Existing shared settings/queue/runtime evidence is missing.'}}
 foreach($path in @($desktop,$HostPath,$pwsh)){$binaries[$path]=Get-NativeHash $path;if(-not $binaries[$path]){throw 'Pinned replacement/runtime binary is missing.'}}
 return [ordered]@{version=1;root=$Root;hostPath=$HostPath;dataDir=$DataDir;desktopExecutable=$desktop;pwsh=$pwsh;paused=$state.paused;registration=$registration;existing=$existing;payload=$payload;preserved=$preserved;binaries=$binaries}
}
function Assert-NativePlan($Plan,[string]$Source,$Port,[switch]$Staged,[switch]$Partial,[string[]]$Retired=@()) {
 $keys=@('version','root','hostPath','dataDir','desktopExecutable','pwsh','paused','registration','existing','payload','preserved','binaries')
 if($Plan.Count -ne $keys.Count -or @($keys|Where-Object {-not $Plan.Contains($_)}).Count -or $Plan.version -ne 1 -or $Plan.paused -isnot [bool]){throw 'Invalid reviewed migration plan.'}
 foreach($path in @($Plan.root,$Source,$Plan.hostPath,$Plan.dataDir,$Plan.desktopExecutable,$Plan.pwsh)){$null=Assert-NativePath $path}
 $expected=@((Get-NativePayload).Keys)+@(Get-NativeRetirable)
 foreach($pair in @(@{map=$Plan.payload;keys=@((Get-NativePayload).Keys)},@{map=$Plan.existing;keys=$expected},@{map=$Plan.preserved;keys=@(Get-NativePreserved)},@{map=$Plan.binaries;keys=@($Plan.desktopExecutable,$Plan.hostPath,$Plan.pwsh)})){
  if($pair.map.Count -ne $pair.keys.Count -or @($pair.keys|Where-Object {-not $pair.map.Contains($_)}).Count){throw 'Migration inventory must contain exactly the fixed owned file set.'}
  foreach($hash in $pair.map.Values){if(($null -eq $hash -and $pair.map -ne $Plan.existing) -or ($null -ne $hash -and $hash -cnotmatch '^[0-9a-f]{64}$')){throw 'Invalid migration hash.'}}
 }
 Assert-NativeRegistration $Plan.registration $Plan.root $Plan.pwsh
 $current=& $Port.registration
 if(($current|ConvertTo-Json -Compress) -cne ($Plan.registration|ConvertTo-Json -Compress)){throw 'Startup registration changed after review.'}
 foreach($path in $Plan.binaries.Keys){if((Get-NativeHash $path) -cne $Plan.binaries[$path]){throw 'Reviewed runtime binary changed.'}}
 foreach($name in $Plan.payload.Keys){if((Get-NativeHash (Assert-NativePath (Join-Path $Source (Get-NativePayload)[$name]))) -cne $Plan.payload[$name]){throw 'Reviewed source payload changed.'}}
 foreach($name in $Plan.preserved.Keys){if((Get-NativeHash (Assert-NativePath (Join-Path $Plan.root $name))) -cne $Plan.preserved[$name]){throw 'Preserved settings, queue runtime or pause evidence changed.'}}
 foreach($name in $Plan.existing.Keys){
  $hash=if($Staged -and $Plan.payload.Contains($name)){$Plan.payload[$name]}else{$Plan.existing[$name]}
  $actual=Get-NativeHash (Assert-NativePath (Join-Path $Plan.root $name))
  if($Partial -and $Plan.payload.Contains($name) -and $actual -ceq $Plan.payload[$name]){continue}
  if($name -in $Retired -and $name -in (Get-NativeRetirable) -and $null -eq $actual){continue}
  if($actual -cne $hash){throw 'Installed owned file changed after review.'}
 }
 $state=Read-NativeJson (Join-Path $Plan.root 'data/pi-state.json');if($state.paused -cne $Plan.paused){throw 'Reviewed paused state changed.'}
}
function Assert-NativeHealth($Plan,$Health) {
 $id=[guid]::Empty
 if($Health.known -cne $true -or $Health.desktopPath -ine $Plan.desktopExecutable -or $Health.hostPath -ine $Plan.hostPath -or $Health.hostParentPid -ne $Health.desktopPid -or $Health.desktopPid -le 0 -or $Health.hostPid -le 0 -or $Health.legacyCount -ne 0 -or -not [guid]::TryParse([string]$Health.status.ownerId,[ref]$id) -or $Health.status.paused -cne $Plan.paused -or $Health.status.error -or $Health.status.listening -cne (-not $Plan.paused)) {throw 'Replacement health/ownership/pause is unverified; no legacy retirement is permitted.'}
}
function Complete-NativeMigration($Plan,[string]$Source,$Port) {
 $receipt=Read-NativeJson (Join-Path $Plan.root 'native-migration.json')
 if($receipt.phase -cne 'awaiting-health' -or $receipt.planHash -cne (& $Port.planHash) -or @($receipt.retired|Where-Object {$_ -notin (Get-NativeRetirable)}).Count){throw 'Incomplete migration does not belong to this exact reviewed plan.'}
 Assert-NativePlan $Plan $Source $Port -Staged -Retired $receipt.retired
 $marker=Read-NativeJson (Join-Path $Plan.root 'native-owner.json')
 $expected=[ordered]@{version=1;backend='pi-native';pwsh=$Plan.pwsh;hostPath=$Plan.hostPath;dataDir=$Plan.dataDir}
 if(($marker|ConvertTo-Json -Compress) -cne ($expected|ConvertTo-Json -Compress)){throw 'Activation marker ownership changed.'}
 $generation=& $Port.health $Plan;Assert-NativeHealth $Plan $generation
 # Revalidate after the asynchronous health request, before deleting only approved files.
 Assert-NativePlan $Plan $Source $Port -Staged -Retired $receipt.retired
 $retired=@($receipt.retired)
 foreach($name in (Get-NativeRetirable)){
  if($Plan.existing[$name]){
   $fresh=& $Port.health $Plan;Assert-NativeHealth $Plan $fresh
   if($fresh.desktopPid -ne $generation.desktopPid -or $fresh.hostPid -ne $generation.hostPid -or $fresh.status.ownerId -cne $generation.status.ownerId){throw 'Replacement generation changed during retirement.'}
   $path=Assert-NativePath (Join-Path $Plan.root $name);$actual=Get-NativeHash $path
   if($null -eq $actual -and $name -in $retired){continue}
   if($actual -cne $Plan.existing[$name]){throw 'Legacy retirement hash changed.'}
   if($name -notin $retired){$retired+=$name;$receipt.retired=$retired;Write-NativeJson (Join-Path $Plan.root 'native-migration.json') $receipt}
   [IO.File]::Delete($path)
  }
 }
 $receipt.phase='verified';$receipt.retired=$retired;$receipt.verifiedAt=[DateTime]::UtcNow.ToString('o');Write-NativeJson (Join-Path $Plan.root 'native-migration.json') $receipt
 return $receipt
}
function Invoke-NativeMigration($Plan,[string]$Source,$Port) {
 Assert-NativeIdle (& $Port.snapshot)
 $marker=Join-Path $Plan.root 'native-owner.json';$receipt=Join-Path $Plan.root 'native-migration.json'
 if([IO.File]::Exists($marker)){throw 'Existing activation must not be overwritten; use Complete for exact owned health confirmation.'}
 if([IO.File]::Exists($receipt)){
  $pending=Read-NativeJson $receipt
  if($pending.phase -cnotin @('staging','awaiting-health') -or $pending.planHash -cne (& $Port.planHash) -or @($pending.retired).Count){throw 'Incomplete migration belongs to another plan or phase.'}
  if($pending.phase -ceq 'awaiting-health'){Assert-NativePlan $Plan $Source $Port -Staged}
 }else{Assert-NativePlan $Plan $Source $Port}
 Assert-NativePlan $Plan $Source $Port -Partial
 & $Port.scan $Source
 Assert-NativeIdle (& $Port.snapshot);Assert-NativePlan $Plan $Source $Port -Partial
 Write-NativeJson $receipt ([ordered]@{phase='staging';planHash=(& $Port.planHash);retired=@();verifiedAt=$null})
 # Disable every old launch/control path first; never create a backup or fallback owner.
 foreach($name in (Get-NativePayload).Keys){
  Assert-NativeIdle (& $Port.snapshot)
  Assert-NativePlan $Plan $Source $Port -Partial
  $destination=Assert-NativePath (Join-Path $Plan.root $name)
  if((Get-NativeHash $destination) -ceq $Plan.payload[$name]){continue}
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination))|Out-Null
  $bytes=[IO.File]::ReadAllBytes((Join-Path $Source (Get-NativePayload)[$name]));$temp=$destination+'.native.tmp'
  if([IO.File]::Exists($temp)){throw 'Unowned interrupted staging file exists.'}
  try{[IO.File]::WriteAllBytes($temp,$bytes);if((Get-NativeHash $temp) -cne $Plan.payload[$name]){throw 'Staging hash mismatch.'};[IO.File]::Move($temp,$destination,$true)}finally{if([IO.File]::Exists($temp)){[IO.File]::Delete($temp)}}
 }
 Assert-NativeIdle (& $Port.snapshot);Assert-NativePlan $Plan $Source $Port -Staged
 Write-NativeJson $receipt ([ordered]@{phase='awaiting-health';planHash=(& $Port.planHash);retired=@();verifiedAt=$null})
 Write-NativeJson $marker ([ordered]@{version=1;backend='pi-native';pwsh=$Plan.pwsh;hostPath=$Plan.hostPath;dataDir=$Plan.dataDir})
 # Existing single shortcut is deliberately not rewritten. It now invokes the guarded native launcher.
 & $Port.launch $Plan
 return Complete-NativeMigration $Plan $Source $Port
}
