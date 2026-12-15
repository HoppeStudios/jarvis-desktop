param([string]$RootPath,[string]$PreviewPath,[switch]$BuildOnly,[switch]$NoApply)
$ErrorActionPreference='Stop'
if($PreviewPath -or $BuildOnly -or $NoApply){throw 'The retired wake settings GUI is not available. Use Pi settings.'}
if($RootPath -and [IO.Path]::GetFullPath($RootPath) -ine (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent)){throw 'Settings target is not the existing installation.'}
& (Join-Path $PSScriptRoot 'open-settings.ps1')
