$ErrorActionPreference = 'Stop'

$installDirectory = Join-Path $env:LOCALAPPDATA 'SikkaDscBridge'
$programsDirectory = [Environment]::GetFolderPath('Programs')
$startupDirectory = [Environment]::GetFolderPath('Startup')
$shortcutName = 'Sikka DSC Bridge.lnk'
$installedExe = Join-Path $installDirectory 'DscTokenBridge.exe'

foreach ($shortcutPath in @(
    (Join-Path $programsDirectory $shortcutName),
    (Join-Path $startupDirectory $shortcutName)
)) {
    if (Test-Path -LiteralPath $shortcutPath -PathType Leaf) {
        Remove-Item -LiteralPath $shortcutPath -Force
    }
}

if (Test-Path -LiteralPath $installedExe -PathType Leaf) {
    Remove-Item -LiteralPath $installedExe -Force
}

if (Test-Path -LiteralPath $installDirectory -PathType Container) {
    $remainingItems = Get-ChildItem -LiteralPath $installDirectory -Force
    if ($remainingItems.Count -eq 0) {
        Remove-Item -LiteralPath $installDirectory
    }
}

Write-Host "Uninstalled Sikka DSC Bridge shortcuts and executable."
Write-Host "Any remaining per-user data in $installDirectory was left untouched."
