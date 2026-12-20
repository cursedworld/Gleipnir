# Run from an x64 MSVC developer shell with CUDA 13, CMake and Ninja.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Destination,
    [ValidateRange(1,16)][int]$Jobs = 3,
    [switch]$Tune
)
$ErrorActionPreference = 'Stop'
function Invoke-Checked([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE) { throw "$Program exited with $LASTEXITCODE" }
}
if (Test-Path -LiteralPath $Destination) { throw 'Choose an unused staging directory' }
Invoke-Checked git @('-c','core.autocrlf=false','clone','--branch','v0.10.0-ada.1','--depth','1',
    'https://github.com/KurrynDev13/Basalt-Ada.git',$Destination)
Push-Location -LiteralPath $Destination
try {
    if ((git rev-parse HEAD) -ne '417b5c4bd3179564c54ebcb6ebc41cd97da26893') { throw 'Unexpected Basalt revision' }
    Invoke-Checked git @('apply',"$PSScriptRoot/basalt.patch")
    $table = 'src/kernels/cuda/ada_q5_tiles.hpp'
    if ($Tune) {
        'static bool ada_q5_tile(int,int,int) { return false; }' | Set-Content $table -Encoding ascii
        Copy-Item "$PSScriptRoot/tune.cpp" .
        @'

add_executable(gleipnir_tune tune.cpp)
target_include_directories(gleipnir_tune PRIVATE ${CMAKE_SOURCE_DIR} ${_gpu_include_directories})
target_link_libraries(gleipnir_tune PRIVATE kernels platform ${_gpu_runtime_target})
'@ | Add-Content CMakeLists.txt -Encoding ascii
    } else {
        Copy-Item "$PSScriptRoot/ada_q5_tiles.hpp" $table
    }
    Invoke-Checked cmake @('-S','.','-B','build','-G','Ninja','-DCMAKE_BUILD_TYPE=Release',
        '-DBUILD_TESTING=ON','-DBASALT_BUILD_BENCH=ON','-DBASALT_MODELS=qwen4exp',
        '-DBASALT_PYTHON_ENV=OFF','-DBASALT_CUDA_RUNPATH=OFF','-DCMAKE_CUDA_ARCHITECTURES=89')
    if ($Tune) {
        Invoke-Checked ninja @('-C','build',"-j$Jobs",'gleipnir_tune')
        foreach ($i in 1..3) {
            Invoke-Checked .\build\gleipnir_tune.exe @() | Set-Content "ada$i.txt" -Encoding ascii
        }
        Invoke-Checked python @("$PSScriptRoot/select_tiles.py",$table,'ada1.txt','ada2.txt','ada3.txt')
    }
    Invoke-Checked ninja @('-C','build',"-j$Jobs",'basalt','mmvq_wide_parity','native_expert_parity',
        'spec_tests','qwen4exp_tier_rank_test')
    Invoke-Checked .\build\spec_tests.exe @()
    Invoke-Checked .\build\qwen4exp_tier_rank_test.exe @()
    Invoke-Checked .\build\mmvq_wide_parity.exe @()
    Invoke-Checked .\build\native_expert_parity.exe @('--synthetic','q5_K/q5_K@2048:512','q5_K/q6_K@2048:512')
    Write-Output "$PWD\bin\basalt.exe"
} finally { Pop-Location }
