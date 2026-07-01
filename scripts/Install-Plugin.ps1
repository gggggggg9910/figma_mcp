param(
    [string[]]$FigmaPluginDirs = @(
        "$env:LOCALAPPDATA\Figma\Plugins\Figma MCP Go",
        "D:\Program Files\Figma\plugin",
        "D:\Program Files\Figma\trackman-bridge\source\figma-mcp-go\plugin"
    )
)

$ErrorActionPreference = "Stop"
$source = Resolve-Path (Join-Path $PSScriptRoot "..\plugin")

Remove-Item Env:FIGMA_PLUGIN_DEPLOY_PATH -ErrorAction SilentlyContinue

function Install-FigmaPluginToDir {
    param(
        [string]$TargetDir,
        [string]$SourceRoot
    )

    if ([string]::IsNullOrWhiteSpace($TargetDir)) {
        return $false
    }

    $parentDir = Split-Path $TargetDir -Parent
    if ($parentDir -and -not (Test-Path $parentDir)) {
        Write-Warning "Skip plugin install, parent directory missing: $TargetDir"
        return $false
    }

    New-Item -ItemType Directory -Force -Path (Join-Path $TargetDir "dist") | Out-Null
    Copy-Item (Join-Path $SourceRoot "manifest.json") $TargetDir -Force
    Copy-Item (Join-Path $SourceRoot "dist\code.js") (Join-Path $TargetDir "dist") -Force
    Copy-Item (Join-Path $SourceRoot "dist\index.html") (Join-Path $TargetDir "dist") -Force
    Write-Host "Installed plugin to $TargetDir"
    return $true
}

& (Join-Path $PSScriptRoot "Build-Plugin.ps1")

$installed = 0
foreach ($dir in $FigmaPluginDirs) {
    if (Install-FigmaPluginToDir -TargetDir $dir -SourceRoot $source) {
        $installed++
    }
}

if ($installed -eq 0) {
    throw "No plugin install targets succeeded. Check -FigmaPluginDirs paths."
}

Write-Host ""
Write-Host "Installed to $installed location(s)."
Write-Host "In Figma Desktop: Plugins -> Development -> Import plugin from manifest (first time only), then Ctrl+Alt+P to reload after updates."
