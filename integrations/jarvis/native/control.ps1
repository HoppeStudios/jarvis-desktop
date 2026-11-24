param([ValidateSet('status','toggle','wake','new-chat','end','disable','resume','reload-settings')][string]$Action='status')
$ErrorActionPreference='Stop'
if($Action -ne 'status'){throw 'Native microphone controls belong to the existing Pi tray. No legacy control request was written.'}
if(-not $env:PI_SCRATCH_DIR){throw 'PI_SCRATCH_DIR is required for temporary status files.'}
$runtime=Get-Content -LiteralPath (Join-Path $PSScriptRoot 'pi-runtime.json') -Raw|ConvertFrom-Json
$id=[guid]::NewGuid().ToString('N');$inputPath=Join-Path $env:PI_SCRATCH_DIR ($id+'.json');$outputPath=Join-Path $env:PI_SCRATCH_DIR ($id+'.result.json')
try{
 [IO.File]::WriteAllText($inputPath,'{"operation":"status"}')
 & $runtime.python (Join-Path $PSScriptRoot 'Pi\wake\desktop_control.py') --root $PSScriptRoot --request $inputPath --result $outputPath
 if($LASTEXITCODE -ne 0){throw 'Native status is unavailable.'}
 $response=Get-Content -LiteralPath $outputPath -Raw|ConvertFrom-Json
 if(-not $response.ok -or -not $response.result.nativeWake){throw 'Native status is unverified.'}
 $response.result.nativeWake|ConvertTo-Json -Compress
}finally{Remove-Item -LiteralPath $inputPath,$outputPath -Force -ErrorAction SilentlyContinue}
