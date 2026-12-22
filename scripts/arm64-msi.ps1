# Requires the ARM64 Visual C++ build tools and aarch64-pc-windows-msvc.
$ErrorActionPreference = 'Stop'
Push-Location "$PSScriptRoot/.."
try {
    python scripts/pack_cpu.py --arch arm64
    if ($LASTEXITCODE) { throw 'ARM64 CPU staging failed' }
    $config = @{bundle = @{resources = @{'target/cpu-package-arm64/' = 'cpu/'}}}
    $config | ConvertTo-Json -Depth 5 | Set-Content src-tauri/target/arm64.json -Encoding ascii
    npm.cmd run tauri -- build --target aarch64-pc-windows-msvc --bundles msi --config src-tauri/target/arm64.json
    if ($LASTEXITCODE) { throw 'ARM64 MSI build failed' }
} finally { Pop-Location }
