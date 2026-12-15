[CmdletBinding()]
param([Parameter(Mandatory)][string]$OutputPath)
$ErrorActionPreference='Stop'
if(-not $env:PI_SCRATCH_DIR){throw 'An existing private session scratch directory is required.'}
$scratch=[IO.Path]::GetFullPath($env:PI_SCRATCH_DIR).TrimEnd('\')+'\'
$output=[IO.Path]::GetFullPath($OutputPath)
if(-not $output.StartsWith($scratch,[StringComparison]::OrdinalIgnoreCase) -or [IO.Path]::GetFileName($output) -cne 'ReviewedDeployment.exe'){throw 'Output must be ReviewedDeployment.exe inside private session scratch.'}
if([IO.File]::Exists($output)){throw 'Do not overwrite an existing reviewed runner.'}
$parent=[IO.Path]::GetDirectoryName($output)
if(-not [IO.Directory]::Exists($parent)){throw 'Create the explicit output directory first.'}
for($path=$parent;$path;$path=[IO.Path]::GetDirectoryName($path)){
 if(([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -ne 0){throw 'Reparse output directory refused.'}
}
$compiler=Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if(-not [IO.File]::Exists($compiler)){throw 'Existing system .NET Framework compiler unavailable.'}
$source=Join-Path $PSScriptRoot 'ReviewedDeployment.cs'
# GUI subsystem has no console: closing/interruption of a launcher console must
# not terminate the separately scheduled waiting coordinator.
& $compiler /nologo /target:winexe /optimize+ /reference:System.Management.dll /reference:System.Runtime.Serialization.dll ('/out:'+$output) $source
if($LASTEXITCODE -ne 0){throw 'Native runner compilation failed.'}
$bytes=[IO.File]::ReadAllBytes($output)
$pe=[BitConverter]::ToInt32($bytes,60)
if($pe -lt 64 -or $pe+94 -gt $bytes.Length -or [BitConverter]::ToUInt32($bytes,$pe) -ne 17744 -or [BitConverter]::ToUInt16($bytes,$pe+92) -ne 2){throw 'Compiled runner is not a Windows GUI-subsystem executable.'}
$sha=[Security.Cryptography.SHA256]::Create()
try{$hash=([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-','').ToLowerInvariant()}finally{$sha.Dispose()}
@{runner=$output;sha256=$hash;subsystem='WindowsGUI';reviewRequired=$true}|ConvertTo-Json -Compress
