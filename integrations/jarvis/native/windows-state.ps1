# Read-only OS evidence. No process/registration mutation or live control API.
function Get-NativeWindowsProcesses([string]$Root) {
 $rows=@(Get-CimInstance Win32_Process -ErrorAction Stop)
 $known=$true;$desktop=@();$hostRows=@();$legacy=@()
 foreach($row in $rows){
  if($row.ProcessId -eq $PID){continue}
  if($row.Name -ieq 'PI-Desktop.exe'){$desktop+=$row;if(-not $row.ExecutablePath -or -not $row.CreationDate){$known=$false}}
  elseif($row.Name -ieq 'pi-desktop-host-core.exe'){$hostRows+=$row;if(-not $row.ExecutablePath -or -not $row.CommandLine -or -not $row.CreationDate){$known=$false}}
  elseif($row.Name -match '^(pwsh|powershell|python|pythonw|node)\.exe$'){
   if(-not $row.CommandLine){$known=$false;continue}
   if($row.CommandLine.IndexOf($Root,[StringComparison]::OrdinalIgnoreCase) -ge 0 -or $row.CommandLine -match '(wake|desktop_control|speech-adapter)\.(ps1|py)|-m\s+jarvis_phone'){$legacy+=$row}
  }
 }
 return @{known=$known;desktop=$desktop;host=$hostRows;legacy=$legacy}
}
function Get-NativeWindowsRegistration([string]$Root) {
 $path=Assert-NativePath (Join-Path ([Environment]::GetFolderPath('Startup')) 'Jarvis Wake.lnk')
 if(-not [IO.File]::Exists($path)){throw 'The existing Jarvis Wake Startup identity is required.'}
 $shell=New-Object -ComObject WScript.Shell;$link=$null
 try{
  $link=$shell.CreateShortcut($path)
  $registration=[ordered]@{target=$link.TargetPath;arguments=$link.Arguments;workingDirectory=$link.WorkingDirectory;hash=(Get-NativeHash $path);conflicts=0}
  foreach($folder in @([Environment]::GetFolderPath('Startup'),[Environment]::GetFolderPath('CommonStartup'))){
   foreach($candidate in @(Get-ChildItem -LiteralPath $folder -File -ErrorAction Stop)){
    if($candidate.FullName -ieq $path){continue}
    if($candidate.Extension -ieq '.lnk'){
     $other=$null;try{$other=$shell.CreateShortcut($candidate.FullName);if(($other.TargetPath+' '+$other.Arguments).IndexOf($Root,[StringComparison]::OrdinalIgnoreCase) -ge 0){$registration.conflicts++}}
     finally{if($other){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($other)}}
    }elseif($candidate.Name -match 'jarvis|wake'){$registration.conflicts++}
   }
  }
  foreach($key in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Run','HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce','HKLM:\Software\Microsoft\Windows\CurrentVersion\Run','HKLM:\Software\Microsoft\Windows\CurrentVersion\RunOnce')){
   if(Test-Path -LiteralPath $key){$item=Get-Item -LiteralPath $key -ErrorAction Stop;foreach($name in $item.GetValueNames()){if(([string]$item.GetValue($name)).IndexOf($Root,[StringComparison]::OrdinalIgnoreCase) -ge 0){$registration.conflicts++}}}
  }
  foreach($task in @(Get-ScheduledTask -ErrorAction Stop)){
   foreach($action in @($task.Actions)){if($action.PSObject.Properties['Execute'] -and ($action.Execute+' '+$action.Arguments+' '+$action.WorkingDirectory).IndexOf($Root,[StringComparison]::OrdinalIgnoreCase) -ge 0){$registration.conflicts++}}
  }
  return $registration
 }finally{if($link){[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($link)};[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($shell)}
}
function Get-NativeHealthOwners($Snapshot,$Plan,[int]$MetadataPid) {
 if(-not $Snapshot.known){throw 'Process ownership is unknown.'}
 $main=@($Snapshot.desktop|Where-Object {$_.ProcessId -eq $MetadataPid -and $_.ExecutablePath -ieq $Plan.desktopExecutable})
 $hostRows=@($Snapshot.host|Where-Object {$_.ExecutablePath -ieq $Plan.hostPath -and $_.ParentProcessId -eq $MetadataPid})
 if($main.Count -ne 1 -or $hostRows.Count -ne 1 -or @($Snapshot.host).Count -ne 1 -or @($Snapshot.desktop|Where-Object {$_.ExecutablePath -ine $Plan.desktopExecutable}).Count){throw 'Replacement process identity is ambiguous.'}
 $adapter=[regex]::Escape((Join-Path $Plan.root 'Pi\native\speech-adapter.ps1'))
 foreach($worker in @($Snapshot.legacy)){
  if($worker.ParentProcessId -ne $hostRows[0].ProcessId -or $worker.ExecutablePath -ine $Plan.pwsh -or $worker.CommandLine -notmatch ('(?i)(?:^|\s)"?'+$adapter+'"?(?=\s|$)') -or $worker.CommandLine -notmatch ('(?i)-ParentPid\s+'+$hostRows[0].ProcessId+'(?:\s|$)') -or $worker.CommandLine -match '(?i)-Fixture'){throw 'Legacy or unowned worker remains active.'}
 }
 return @{main=$main[0];host=$hostRows[0]}
}
