$ErrorActionPreference = "Stop"

$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
  $csc = "C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe"
}
if (-not (Test-Path $csc)) {
  Write-Error "Windows .NET Framework C# compiler (csc.exe) was not found."
  exit 1
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$source = Join-Path $scriptDir "SikkaDscBridge.cs"
$outExe = Join-Path $scriptDir "SikkaDscBridge.exe"

Write-Host "Compiling SikkaDscBridge.exe using $csc ..."
& $csc /nologo /optimize+ /platform:x64 /target:exe /out:$outExe `
  /r:System.dll `
  /r:System.Core.dll `
  /r:System.Security.dll `
  /r:System.Web.Extensions.dll `
  $source

if ($LASTEXITCODE -ne 0) {
  Write-Error "Compilation failed with exit code $LASTEXITCODE"
  exit $LASTEXITCODE
}

Write-Host "Built $outExe successfully."
if ($args -contains "--run") {
  Write-Host "Starting SikkaDscBridge.exe..."
  & $outExe
}
