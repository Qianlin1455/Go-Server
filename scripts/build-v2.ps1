#requires -Version 7.2
# Build a local host-platform package. Do not overwrite an existing release.
param([string]$Destination = "artifacts/trace-$(Get-Date -Format yyyyMMdd-HHmmss)")
$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)
try {
    $out = [IO.Path]::GetFullPath($Destination, (Get-Location).Path)
    if (Test-Path -LiteralPath $out) { throw "Choose a new directory for the package" }
    $suffix = if ($IsWindows) { '.exe' } else { '' }
    npm --prefix web ci --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
    npm --prefix web test
    if ($LASTEXITCODE -ne 0) { throw 'web tests failed' }
    npm --prefix web run build
    if ($LASTEXITCODE -ne 0) { throw 'web build failed' }
    New-Item -ItemType Directory -Path "$out/web" | Out-Null
    foreach ($entry in 'server', 'trace-mcp') {
        go build -trimpath -o "$out/$entry$suffix" "./cmd/$entry"
        if ($LASTEXITCODE -ne 0) { throw "go build failed for $entry" }
    }
    Copy-Item -LiteralPath web/dist -Destination "$out/web" -Recurse
    Copy-Item -LiteralPath migrations -Destination $out -Recurse
    $files = Get-ChildItem -LiteralPath $out -File -Recurse | Sort-Object FullName
    $files | ForEach-Object {
        $relative = [IO.Path]::GetRelativePath($out, $_.FullName).Replace('\','/')
        "$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant())  $relative"
    } | Set-Content -LiteralPath "$out/SHA256SUMS" -Encoding utf8NoBOM
    Write-Host "Local build at $out"
} finally {
    Pop-Location
}
