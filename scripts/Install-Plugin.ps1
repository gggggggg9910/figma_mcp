param(
    [string]$FigmaPluginDir = "$env:LOCALAPPDATA\Figma\Plugins\Figma MCP Go"
)

$ErrorActionPreference = "Stop"
$source = Resolve-Path (Join-Path $PSScriptRoot "..\plugin")

& (Join-Path $PSScriptRoot "Build-Plugin.ps1")

New-Item -ItemType Directory -Force -Path (Join-Path $FigmaPluginDir "dist") | Out-Null
Copy-Item (Join-Path $source "manifest.json") $FigmaPluginDir -Force
Copy-Item (Join-Path $source "dist\code.js") $FigmaPluginDir\dist -Force
Copy-Item (Join-Path $source "dist\index.html") $FigmaPluginDir\dist -Force

Write-Host "Installed plugin to $FigmaPluginDir"
Write-Host "In Figma Desktop: Plugins -> Development -> Import plugin from manifest (first time only)"
