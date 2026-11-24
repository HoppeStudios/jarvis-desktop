# Private child NDJSON v1. The adapter opens speech/microphone only on start.
# Parent owns activation/policy. stop keeps the ownership mutex until EOF/exit.
# Commands (case-sensitive, no extra keys): start/resume + settings; stop; observe.
# Fatal protocol/device failures emit only a fixed code and exit nonzero.
param([switch]$Fixture, [switch]$FixtureOwnCapture, [int]$ParentPid=0, [string]$FixtureMutexName='')
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Set-StrictMode -Version 3
$transport=$null; $mutex=$null; $ownsMutex=$false; $parent=$null
$script:recognizer=$null; $script:listening=$false; $script:settings=$null
$script:fixturePresenceError=$false
$script:speechInitializationAttempted=$false
# Some pinned pwsh hosts preload System.Speech before executing any script.
$speechAssembliesAtEntry=@([AppDomain]::CurrentDomain.GetAssemblies() | Where-Object {$_.GetName().Name -eq 'System.Speech'}).Count
$exitCode=0; $failureCode='adapter-unavailable'
$eventNames=@('JarvisAdapterRecognized','JarvisAdapterSpeech','JarvisAdapterRejected','JarvisAdapterCompleted')

function Send-Event([hashtable]$Value) {
  $transport.Emit(($Value | ConvertTo-Json -Compress -Depth 5))
}
function Assert-Keys($Command,[string[]]$Keys) {
  $actual=@($Command.PSObject.Properties.Name)
  if($actual.Count -ne $Keys.Count){throw 'Invalid command'}
  foreach($key in $actual){if($key -cnotin $Keys){throw 'Invalid command'}}
}
function Assert-Settings($Value) {
  if($Value -isnot [pscustomobject] -or $Value.commandOverrides -isnot [pscustomobject] -or $Value.wakePhrases -isnot [array]){throw 'Invalid settings'}
  # Legacy validation remains authoritative for grammar and ranges; explicitly
  # reject NaN/non-numbers, which legacy TryParse alone cannot exclude.
  foreach($key in @('minimumConfidence','pollIntervalSeconds','notificationRate','notificationVolume','announcementMaxChars','announcementTimeoutSeconds','endSilenceMilliseconds','ambiguousSilenceMilliseconds','invitationCooldownMinutes','invitationTimeoutSeconds','returnIdleSeconds')){
    if($Value.PSObject.Properties.Name -contains $key){
      $number=0.0
      if(-not [double]::TryParse([string]$Value.$key,[Globalization.NumberStyles]::Float,[Globalization.CultureInfo]::InvariantCulture,[ref]$number) -or -not [double]::IsFinite($number)){throw 'Invalid settings'}
    }
  }
  Assert-JarvisSettings $Value
}
function Stop-Listening {
  $script:listening=$false
  try {
    if($null -ne $script:recognizer){
      try {$script:recognizer.RecognizeAsyncCancel()}
      finally {$script:recognizer.Dispose()}
    }
  } finally {
    $script:recognizer=$null
    foreach($name in $eventNames){
      Unregister-Event -SourceIdentifier $name -ErrorAction SilentlyContinue
      Get-Event -SourceIdentifier $name -ErrorAction SilentlyContinue | Remove-Event -ErrorAction SilentlyContinue
    }
    $script:settings=$null
  }
}
function Start-Listening($Value) {
  Assert-Settings $Value
  if($script:listening){throw 'Already listening'}
  $script:settings=$Value
  if(-not $Fixture){
    $script:speechInitializationAttempted=$true
    . (Join-Path $PSScriptRoot 'speech-device.ps1')
    Start-DeviceRecognition $Value
  }
  $script:listening=$true
  Send-Event @{event='listening';listening=$true}
}
function Send-Recognition($Result) {
  if(-not $script:listening){return}
  $confidence=[double]$Result.Confidence
  if(-not [double]::IsFinite($confidence) -or $confidence -lt 0 -or $confidence -gt 1){return}
  $action=Get-JarvisAction $Result
  if($null -ne $action){
    $eventId=[guid]::NewGuid().ToString('N')
    if($Result.PSObject.Properties.Name -contains 'Audio' -and $null -ne $Result.Audio){
      $audio=$Result.Audio
      $eventId=([string]$audio.StartTime.Ticks+':'+[string]$audio.AudioPosition.Ticks+':'+[string]$audio.Duration.Ticks)
    }
    Send-Event @{event='recognized';action=$action;confidence=$confidence;eventId=$eventId}
  }
}
function Send-Presence {
  try {
    if($Fixture){
      if($script:fixturePresenceError){throw 'Unknown capture'}
      $unlocked=$true; $idle=12.0; $capture=@(if($FixtureOwnCapture){$PID}else{4242})
    } else {
      if(-not ('JarvisPiPresence' -as [type])){Add-Type -Path (Join-Path $wakeRoot 'presence.cs')}
      $unlocked=[JarvisPiPresence]::Unlocked()
      $idle=[JarvisPiPresence]::IdleSeconds()
      $capture=@([JarvisPiPresence]::CaptureProcesses())
    }
    if(-not [double]::IsFinite($idle) -or $idle -lt 0 -or $capture.Count -gt 256){throw 'Unknown presence'}
    Send-Event @{event='presence';unlocked=$unlocked;idleSeconds=$idle;capturePids=$capture}
  } catch {
    # Unknown CoreAudio state is never represented by an empty PID list.
    Send-Event @{event='error';code='presence-unavailable'}
  }
}

try {
  if(-not $IsWindows -or $PSVersionTable.PSVersion.Major -lt 7){throw 'Unsupported platform'}
  if($FixtureOwnCapture -and -not $Fixture){throw 'Fixture disabled'}
  if($FixtureMutexName -and (-not $Fixture -or $FixtureMutexName -cnotmatch '^Local\\JarvisWakeWord\.Fixture-[a-f0-9]{32}$')){throw 'Invalid fixture mutex'}
  Add-Type -Path (Join-Path $PSScriptRoot 'adapter-stdio.cs')
  $transport=[JarvisAdapterStdio]::new()
  $wakeRoot=Join-Path (Split-Path $PSScriptRoot -Parent) 'wake'
  . (Join-Path $wakeRoot 'configuration.ps1')
  . (Join-Path $wakeRoot 'commands.ps1')
  if($ParentPid -eq 0){$ParentPid=[int](Get-CimInstance Win32_Process -Filter "ProcessId=$PID").ParentProcessId}
  if($ParentPid -le 0 -or $ParentPid -eq $PID){throw 'Invalid parent'}
  $parent=[Diagnostics.Process]::GetProcessById($ParentPid)
  if($parent.HasExited){throw 'Parent exited'}
  $name=if($FixtureMutexName){$FixtureMutexName}else{'Local\JarvisWakeWord'}
  $mutex=[Threading.Mutex]::new($false,$name)
  $failureCode='ownership-conflict'
  try {$ownsMutex=$mutex.WaitOne(0)} catch [Threading.AbandonedMutexException] {$ownsMutex=$true}
  if(-not $ownsMutex){throw 'Ownership conflict'}
  Send-Event @{event='ready';pid=$PID}
  while(-not $parent.HasExited){
    $failureCode='invalid-command'
    if($transport.Failure){$failureCode=$transport.Failure;throw 'Transport failure'}
    if($transport.Eof){break}
    $line=$transport.Take()
    if($null -ne $line){
      [JarvisAdapterStdio]::ValidateJson($line)
      $command=ConvertFrom-Json -InputObject $line -Depth 8
      if($command.operation -isnot [string]){throw 'Invalid operation'}
      switch -CaseSensitive ($command.operation){
        {$_ -cin @('start','resume')} {
          Assert-Keys $command @('operation','settings')
          Assert-Settings $command.settings
          $failureCode='start-failed'
          Start-Listening $command.settings
        }
        'stop' {
          Assert-Keys $command @('operation')
          $failureCode='stop-failed'
          Stop-Listening
          Send-Event @{event='listening';listening=$false}
        }
        'observe' {Assert-Keys $command @('operation'); Send-Presence}
        'fixture' {
          if(-not $Fixture){throw 'Fixture disabled'}
          switch -CaseSensitive ($command.kind){
            'resources' {
              Assert-Keys $command @('operation','kind')
              $speechCount=@([AppDomain]::CurrentDomain.GetAssemblies() | Where-Object {$_.GetName().Name -eq 'System.Speech'}).Count
              Send-Event @{event='fixture-resources';speechAssemblyAdded=($speechCount -gt $speechAssembliesAtEntry);speechInitializationAttempted=$script:speechInitializationAttempted;presenceLoaded=($null -ne ('JarvisPiPresence' -as [type]));recognizerCreated=($null -ne $script:recognizer)}
            }
            'recognition' {
              Assert-Keys $command @('operation','kind','action','confidence')
              if(-not $script:listening -or $command.action -isnot [string] -or $command.action.Length -gt 32 -or ($command.confidence -isnot [long] -and $command.confidence -isnot [double])){throw 'Invalid fixture'}
              Send-Recognition ([pscustomobject]@{Confidence=$command.confidence;Semantics=[pscustomobject]@{Value=$command.action}})
            }
            'speech' {
              Assert-Keys $command @('operation','kind')
              if(-not $script:listening){throw 'Invalid fixture'}
              Send-Event @{event='speech'}
            }
            'presence-error' {Assert-Keys $command @('operation','kind');$script:fixturePresenceError=$true}
            default {throw 'Invalid fixture'}
          }
        }
        default {throw 'Invalid operation'}
      }
    }
    $failureCode='recognition-failed'
    $pending=@(Get-Event -ErrorAction SilentlyContinue)
    if($pending.Count -gt 128){throw 'Event overflow'}
    foreach($item in $pending){
      try {
        if(-not $script:listening){continue}
        switch ($item.SourceIdentifier){
          'JarvisAdapterRecognized' {Send-Recognition $item.SourceEventArgs.Result}
          'JarvisAdapterSpeech' {Send-Event @{event='speech'}}
          'JarvisAdapterRejected' {Send-Event @{event='speech'}}
          'JarvisAdapterCompleted' {throw 'Recognition ended unexpectedly'}
        }
      } finally {Remove-Event -EventIdentifier $item.EventIdentifier -ErrorAction SilentlyContinue}
    }
    if($transport.Eof){break}
    # Only transport/liveness pumping; invitation timing belongs to the parent.
    if($null -eq $line){Start-Sleep -Milliseconds 20}
  }
} catch {
  $exitCode=1
  if($null -ne $transport){try {Send-Event @{event='error';code=$failureCode}} catch {}}
} finally {
  try {
    $wasListening=$script:listening
    Stop-Listening
    if($wasListening -and $null -ne $transport){Send-Event @{event='listening';listening=$false}}
  } catch {
    $exitCode=1
    if($null -ne $transport){try {Send-Event @{event='error';code='cleanup-failed'}} catch {}}
  } finally {
    if($ownsMutex){$mutex.ReleaseMutex()}
    if($null -ne $mutex){$mutex.Dispose()}
    if($null -ne $parent){$parent.Dispose()}
    if($null -ne $transport){$transport.Dispose()}
  }
}
exit $exitCode
