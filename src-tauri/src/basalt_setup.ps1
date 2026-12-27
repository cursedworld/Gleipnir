# Embedded in Gleipnir. Setup never starts inference.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$root = [IO.Path]::GetFullPath($env:GLEIPNIR_ROOT)
$ampere = $env:GLEIPNIR_ENGINE -eq 'ampere'
if ($ampere) {
    $release = 'basalt-v0.11.0-ampere.2-windows-x64'
    $url = "https://github.com/dunkman/Basalt-Ampere/releases/download/v0.11.0-ampere.2/$release.zip"
    $digest = '1c7992941a51fec20169ae7c6145455b428bb948e00740a9547174e54fd84638'
    $size = 91518161
} else {
    $release = 'basalt-v0.10.0-ada.1-windows-x64'
    $url = "https://github.com/KurrynDev13/Basalt-Ada/releases/download/v0.10.0-ada.1/$release.zip"
    $digest = 'f25b7de09aa33f0262a5f1289ecce45f15c8b356eb55dc7b2e85de613f991104'
    $size = 85997272
}
$engine = Join-Path $root $release
$packs = Join-Path $root 'models'
$catalog = $env:GLEIPNIR_PACKS | ConvertFrom-Json
$variant = $env:GLEIPNIR_VARIANT
$spec = $catalog.$variant
if (!$spec) { throw 'Unknown Basalt Q5 variant' }
$pack = Join-Path $packs $spec.file
$action = $env:GLEIPNIR_ACTION
$revision = 'd3fd97d131f05c6012ad471b766792d6261cb509'
$tools = Join-Path $root "Basalt-Ada-$revision"
$env:UV_CACHE_DIR = Join-Path $root 'uv-cache'
$env:UV_PYTHON_INSTALL_DIR = Join-Path $root 'python'
$env:UV_PROJECT_ENVIRONMENT = Join-Path $engine '.venv'
$env:PYTHONUTF8 = '1'
$env:PYTHONPATH = ''
$env:PYTHONHOME = ''
$env:PYTHONNOUSERSITE = '1'

function Assert-Room([long]$Bytes) {
    $free = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($root)).AvailableFreeSpace
    if ($free -lt ($Bytes + 2GB)) {
        throw ('SSD: {0:N1} GiB free, need {1:N1} GiB' -f ($free / 1GB), (($Bytes + 2GB) / 1GB))
    }
}

function Get-VerifiedFile($Url, $Path, $Hash, [long]$Size = 0) {
    $partial = "$Path.part"
    $exists = [IO.File]::Exists($Path)
    if (!$exists) {
        $have = if ([IO.File]::Exists($partial)) { ([IO.FileInfo]$partial).Length } else { 0 }
        if ($have -and (!$Size -or $have -gt $Size)) {
            if (!$Size -and (Get-FileHash -Algorithm SHA256 -LiteralPath $partial).Hash -eq $Hash) {
                [IO.File]::Move($partial, $Path)
                return
            }
            [IO.File]::Move($partial, "$partial.bad-$([guid]::NewGuid())")
            $have = 0
        }
        Assert-Room ([Math]::Max([long]0, ($Size - $have)))
        if (!$Size -or $have -ne $Size) {
            Write-Output "GET $([IO.Path]::GetFileName($Path))"
            & "$env:SystemRoot\System32\curl.exe" --fail --location --proto '=https' --proto-redir '=https' --retry 3 --speed-limit 1024 --speed-time 90 --silent --show-error --continue-at - --output $partial $Url
            if ($LASTEXITCODE) { throw "Download failed ($LASTEXITCODE). Retry to resume." }
        }
    }
    $file = if ($exists) { $Path } else { $partial }
    Write-Output "SHA-256 $([IO.Path]::GetFileName($Path))"
    if (($Size -and ([IO.FileInfo]$file).Length -ne $Size) -or (Get-FileHash -Algorithm SHA256 -LiteralPath $file).Hash -ne $Hash) {
        if (!$exists) { [IO.File]::Move($partial, "$partial.bad-$([guid]::NewGuid())") }
        throw "SHA-256 mismatch: $file"
    }
    if (!$exists) { [IO.File]::Move($partial, $Path) }
}

function Install-Tree($Archive, $Folder) {
    if ([IO.File]::Exists((Join-Path $Folder '.gleipnir-installed'))) { return }
    if ([IO.Directory]::Exists($Folder)) { throw "Folder already exists: $Folder" }
    Write-Output "ZIP $([IO.Path]::GetFileName($Archive))"
    $stage = Join-Path $root "unpack-$([guid]::NewGuid())"
    Expand-Archive -LiteralPath $Archive -DestinationPath $stage
    $tree = Join-Path $stage ([IO.Path]::GetFileName($Folder))
    [IO.File]::WriteAllText((Join-Path $tree '.gleipnir-installed'), '1')
    [IO.Directory]::Move($tree, $Folder)
    [IO.Directory]::Delete($stage)
}

try {
    if ($root -notmatch '^[A-Za-z]:\\.*\\Basalt-Ada$' -and $root -notmatch '^[A-Za-z]:\\Basalt-Ada$') { throw 'Choose a local folder' }
    [void][IO.Directory]::CreateDirectory($packs)
    if ($action -notin @('install','pack','convert','draft','restore')) { throw 'Invalid operation' }
    if ($action -eq 'install' -or ![IO.File]::Exists("$engine\.venv\Scripts\python.exe") -or ![IO.File]::Exists("$engine\bin\basalt.exe")) {
        Assert-Room 1GB
        $zip = Join-Path $root "$release.zip"
        Get-VerifiedFile $url $zip $digest $size
        Install-Tree $zip $engine
        $uv = (Get-Command uv.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        if (!$uv) {
            $uvzip = Join-Path $root 'uv-0.13.10.zip'
            Get-VerifiedFile 'https://github.com/astral-sh/uv/releases/download/0.13.10/uv-x86_64-pc-windows-msvc.zip' $uvzip '297b3881fe1adfb922becc2c1613202abb41dc83ea5ff43d472aa087ca1f8683'
            $uvHome = Join-Path $root 'uv-0.13.10'
            Expand-Archive -LiteralPath $uvzip -DestinationPath $uvHome -Force
            $uv = Join-Path $uvHome 'uv.exe'
        }
        Write-Output 'Python / uv sync'
        & $uv sync --directory $engine --frozen --no-build --quiet
        if ($LASTEXITCODE) { throw 'uv sync failed' }
    }
    if (![IO.File]::Exists("$engine\.venv\Scripts\python.exe") -or ![IO.File]::Exists("$engine\bin\basalt.exe")) {
        throw "Incomplete installation: $engine"
    }
    if (!$ampere -and $action -eq 'install' -and $env:GLEIPNIR_ADA_SOURCE) {
        $ada = Join-Path $engine 'bin\basalt-gleipnir-sm89-014.exe'
        $sha = $env:GLEIPNIR_ADA_SHA256
        if ($sha -notmatch '^[0-9a-f]{64}$') { throw 'Missing CUDA build digest' }
        if ([IO.File]::Exists($ada)) {
            if ((Get-FileHash -LiteralPath $ada -Algorithm SHA256).Hash -ne $sha) { throw "Different CUDA build already exists: $ada" }
        } else {
            $temp = "$ada.$([guid]::NewGuid()).part"
            try {
                [IO.File]::Copy($env:GLEIPNIR_ADA_SOURCE, $temp)
                if ((Get-FileHash -LiteralPath $temp -Algorithm SHA256).Hash -ne $sha) { throw 'CUDA build checksum mismatch' }
                [IO.File]::Move($temp, $ada)
            } finally { [IO.File]::Delete($temp) }
        }
    }
    if ($action -eq 'pack') {
        if ([IO.File]::Exists("$pack.draft.pending")) { throw "Restore the unfinished Q5 first" }
        if ([IO.File]::Exists($pack) -and ([IO.FileInfo]$pack).Length -eq $spec.draftSize) {
            $action = 'verify'
        } else {
            Get-VerifiedFile $spec.url $pack $spec.sha $spec.size
            Write-Output "PACK=$pack"
        }
    }
    if ($action -in @('draft','restore','verify')) {
        if (!$env:GLEIPNIR_DRAFT_CODE) { throw 'Missing draft preparation code' }
        $env:GLEIPNIR_DRAFT_CODE | & "$engine\.venv\Scripts\python.exe" -I -S -u -X utf8 - $action $pack "$engine\data\draft-vocab\qwen4-mtp.txt"
        if ($LASTEXITCODE) { exit 1 }
        Write-Output "PACK=$pack"
    }
    if ($action -eq 'convert') {
        $inputFile = Get-Item -LiteralPath $env:GLEIPNIR_GGUF
        if ($inputFile.Extension -ne '.gguf' -or $inputFile.PSIsContainer) { throw 'Select a Qwen4 GGUF file' }
        $stem = $inputFile.BaseName
        $bytes = $inputFile.Length
        if ($stem -match '^(.+)-(\d{5})-of-(\d{5})$') {
            $stem = $Matches[1]
            $count = [int]$Matches[3]
            if ($Matches[2] -ne '00001' -or $count -gt 999 -or $count -lt 1) { throw 'Select GGUF shard 00001' }
            for ($i=2; $i -le $count; $i++) {
                $shard = Join-Path $inputFile.DirectoryName ('{0}-{1:D5}-of-{2:D5}.gguf' -f $stem,$i,$count)
                $bytes += (Get-Item -LiteralPath $shard).Length
            }
        }
        $target = Join-Path $packs "$stem-local.basalt"
        if ([IO.File]::Exists($target)) { throw "Already exists: $target" }
        Assert-Room ($bytes + 2GB)
        $donor = Get-Item -LiteralPath $env:GLEIPNIR_DONOR
        if ($donor.Extension -ne '.basalt' -or $donor.PSIsContainer) { throw 'Select a matching DFlash2 .basalt pack' }
        $archive = Join-Path $root 'converter-d3fd97d.zip'
        Get-VerifiedFile "https://codeload.github.com/KurrynDev13/Basalt-Ada/zip/$revision" $archive 'ccd634468ea16df7982a47b66db835a059a2892cb3e599ee76843b17a28463e4' 18121096
        Install-Tree $archive $tools
        $tmp = Join-Path $packs "$stem-local.partial.basalt"
        if ([IO.File]::Exists($tmp)) { throw "Check previous incomplete conversion: $tmp" }
        Write-Output "GGUF -> $target"
        $env:OMP_NUM_THREADS = '2'
        & "$engine\.venv\Scripts\python.exe" -u "$tools\tools\convert\convert.py" --gguf $inputFile.FullName --compat-bf16 --sections-from $donor.FullName --out $tmp
        if ($LASTEXITCODE) { throw "Conversion failed: $tmp" }
        $reader = [IO.File]::OpenRead($tmp)
        try {
            $header = [byte[]]::new(65536)
            if ($reader.Read($header, 0, 65536) -ne 65536 -or [Text.Encoding]::ASCII.GetString($header,0,8) -ne 'BASALTMF' -or
                [Text.Encoding]::ASCII.GetString($header) -notmatch 'dflash2') {
                throw "Missing DFlash2 or invalid Basalt pack: $tmp"
            }
        } finally { $reader.Dispose() }
        [IO.File]::Move($tmp, $target)
        Write-Output "PACK=$target"
    }
    Write-Output "EXE=$engine\bin\basalt.exe"
} catch {
    Write-Output "ERROR: $($_.Exception.Message)"
    exit 1
}
