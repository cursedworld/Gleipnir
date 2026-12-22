param([Parameter(Mandatory)][string]$Engine)
$ErrorActionPreference = 'Stop'
$source = (Resolve-Path -LiteralPath $Engine).Path
$previous = $env:GLEIPNIR_ADA_SHA256
Push-Location "$PSScriptRoot/../.."
try {
    python scripts/pack_cpu.py --arch amd64
    if ($LASTEXITCODE) { throw 'CPU staging failed' }
    $dir = 'src-tauri/target/ada-package'
    [void](New-Item -ItemType Directory -Force $dir)
    $file = 'basalt-gleipnir-sm89-014.exe'
    Copy-Item -LiteralPath $source -Destination "$dir/$file" -Force
    $env:GLEIPNIR_ADA_SHA256 = (Get-FileHash "$dir/$file" -Algorithm SHA256).Hash
    # Merge with the normal resources so a plain Tauri dev build needs no CUDA toolkit.
    $config = @{ bundle = @{ resources = @{
        "target/cpu-package/" = "cpu/"
        "target/ada-package/$file" = "ada/$file"
        "../scripts/ada/BASALT-LICENSE.txt" = 'ada/LICENSE.basalt'
        "../scripts/ada/THIRD_PARTY_LICENSES.txt" = 'ada/THIRD_PARTY_LICENSES'
    } } } | ConvertTo-Json -Depth 5
    $config | Set-Content "$dir/bundle.json" -Encoding ascii
    npm.cmd run tauri -- build --bundles msi --config "$dir/bundle.json"
    if ($LASTEXITCODE) { throw 'MSI build failed' }
} finally {
    $env:GLEIPNIR_ADA_SHA256 = $previous
    Pop-Location
}
