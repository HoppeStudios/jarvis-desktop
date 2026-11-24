param([switch]$StartPaused)
$ErrorActionPreference='Stop'
$marker=Join-Path $PSScriptRoot 'native-owner.json'
if(-not (Test-Path -LiteralPath $marker -PathType Leaf)){throw 'Native migration is incomplete. No legacy fallback is permitted.'}
$config=Get-Content -LiteralPath $marker -Raw|ConvertFrom-Json
if($config.version -ne 1 -or $config.backend -cne 'pi-native'){throw 'Native activation is invalid.'}
if($StartPaused){throw 'Paused state is imported from the existing profile; use the Pi tray after startup.'}
& (Join-Path $PSScriptRoot 'Pi\wake\desktop-launch.ps1') -Background
