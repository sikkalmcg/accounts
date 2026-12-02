$ErrorActionPreference = 'Stop'

$sourceExe = Join-Path $PSScriptRoot 'DscTokenBridge.exe'
if (-not (Test-Path -LiteralPath $sourceExe -PathType Leaf)) {
    throw "DscTokenBridge.exe was not found beside this installer. Publish the bridge first."
}

$installDirectory = Join-Path $env:LOCALAPPDATA 'SikkaDscBridge'
$programsDirectory = [Environment]::GetFolderPath('Programs')
$startupDirectory = [Environment]::GetFolderPath('Startup')
$shortcutName = 'Sikka DSC Bridge.lnk'
$installedExe = Join-Path $installDirectory 'DscTokenBridge.exe'

New-Item -ItemType Directory -Path $installDirectory -Force | Out-Null
Copy-Item -LiteralPath $sourceExe -Destination $installedExe -Force

$shell = New-Object -ComObject WScript.Shell
foreach ($shortcutPath in @(
    (Join-Path $programsDirectory $shortcutName),
    (Join-Path $startupDirectory $shortcutName)
)) {
    $shortcut = $shell.CreateShortcut($shortcutPath)
    $shortcut.TargetPath = $installedExe
    $shortcut.WorkingDirectory = $installDirectory
    $shortcut.Description = 'Starts the local Sikka DSC Bridge for this Windows user.'
    $shortcut.Save()
}

Write-Host "Installed Sikka DSC Bridge for the current Windows user."
Write-Host "Start Menu: $programsDirectory\$shortcutName"
Write-Host "The bridge will also start at this user's logon."
