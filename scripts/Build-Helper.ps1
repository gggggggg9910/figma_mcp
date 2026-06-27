param(
    [string]$OutputDir = (Join-Path $PSScriptRoot "..\bin")
)

$ErrorActionPreference = "Stop"
$root = Resolve-Path (Join-Path $PSScriptRoot "..")

New-Item -ItemType Directory -Force -Path $OutputDir | Out-Null

Push-Location $root
try {
    go build -o (Join-Path $OutputDir "figma-helper-daemon.exe") .\cmd\figma-helper-daemon
    go build -o (Join-Path $OutputDir "figma-mcp-adapter.exe") .\cmd\figma-mcp-adapter
    go build -o (Join-Path $OutputDir "figma-mcp-go.exe") .\cmd\figma-mcp-go
    Write-Host "Built helper binaries in $OutputDir"
}
finally {
    Pop-Location
}
