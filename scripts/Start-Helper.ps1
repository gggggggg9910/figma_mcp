param(
    [string]$HostName = "127.0.0.1",
    [int]$Port = 1994,
    [string]$ExePath = (Join-Path $PSScriptRoot "..\bin\figma-helper-daemon.exe")
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path -LiteralPath $ExePath)) {
    Write-Host "Helper not found at $ExePath — building..."
    & (Join-Path $PSScriptRoot "Build-Helper.ps1")
}

Write-Host "Starting figma-helper-daemon on http://$HostName`:$Port"
Write-Host "Health: http://$HostName`:$Port/health"
Write-Host "Keep this window open while Figma and Unity export UI Toolkit assets."

& $ExePath -ip $HostName -port $Port
