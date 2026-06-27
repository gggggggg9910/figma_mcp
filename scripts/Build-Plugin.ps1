param(
    [string]$DeployPath = ""
)

$ErrorActionPreference = "Stop"
$pluginDir = Resolve-Path (Join-Path $PSScriptRoot "..\plugin")

if ($DeployPath) {
    $env:FIGMA_PLUGIN_DEPLOY_PATH = $DeployPath
}

Push-Location $pluginDir
try {
    if (-not (Test-Path "node_modules")) {
        npm install
    }
    npm run build:trackman
}
finally {
    Remove-Item Env:FIGMA_PLUGIN_DEPLOY_PATH -ErrorAction SilentlyContinue
    Pop-Location
}
