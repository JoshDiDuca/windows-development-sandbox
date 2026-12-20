#Requires -Version 5.1
<#
.SYNOPSIS
  Measures parallel builds inside a sandbox (Rust, dotnet, C++), on the sandbox's disk and on the shared folder.
.DESCRIPTION
  Run it INSIDE a sandbox, from the repo. It builds synthetic projects that it generates itself (no downloads),
  N builds of each kind at once: cold, then once more after touching 5 files. It samples memory, processors, the
  paging file and the share's write latency every second, and writes C:\AgentData\logs\parity-bench-<time>.json.
.PARAMETER Parallel
  How many builds of each kind run at the same time.
.PARAMETER Location
  local = $env:TEMP\parity-bench, share = $env:AGENT_WORKSPACE\.parity-bench (deleted at the end), both = each in turn.
.PARAMETER Kinds
  Any of rust, dotnet, cpp.
#>
[CmdletBinding()]
param(
    [int]$Parallel = 6,
    [ValidateSet('local', 'share', 'both')][string]$Location = 'both',
    [ValidateSet('rust', 'dotnet', 'cpp')][string[]]$Kinds = @('rust', 'dotnet', 'cpp')
)

$ErrorActionPreference = 'Stop'

if (-not (Test-Path -LiteralPath 'C:\AgentLaunch')) {
    throw 'This script runs inside a sandbox (C:\AgentLaunch is missing). Start a sandbox and run it there.'
}
if ($Parallel -lt 1) { throw '-Parallel must be at least 1.' }

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$logDir = 'C:\AgentData\logs'
$resultFile = Join-Path $logDir ('parity-bench-' + $stamp + '.json')
$memoryLogs = Join-Path $logDir 'memory-*.log'

$roots = @{ local = (Join-Path $env:TEMP 'parity-bench') }
if ($env:AGENT_WORKSPACE) { $roots['share'] = (Join-Path $env:AGENT_WORKSPACE '.parity-bench') }
$locations = @()
if ($Location -eq 'local' -or $Location -eq 'both') { $locations += 'local' }
if ($Location -eq 'share' -or $Location -eq 'both') {
    if ($roots.ContainsKey('share')) { $locations += 'share' } else { Write-Warning 'AGENT_WORKSPACE is not set: the share runs are skipped.' }
}

function Write-TextFile {
    param([string]$Path, [string]$Text)
    $parentDir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $parentDir)) { New-Item -ItemType Directory -Path $parentDir -Force | Out-Null }
    [System.IO.File]::WriteAllText($Path, $Text, (New-Object System.Text.UTF8Encoding($false)))
}

function Get-FirstExisting {
    param([string[]]$Paths)
    foreach ($p in $Paths) { if ($p -and (Test-Path -LiteralPath $p)) { return $p } }
    return $null
}

function Find-VcVars {
    $candidates = @('C:\AgentData\tools\visualstudio\persist\Community\VC\Auxiliary\Build\vcvars64.bat')
    $found = Get-FirstExisting $candidates
    if ($found) { return $found }
    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
    if (Test-Path -LiteralPath $vswhere) {
        $vsRoot = & $vswhere -latest -products * -property installationPath 2>$null | Select-Object -First 1
        if ($vsRoot) { return Get-FirstExisting @((Join-Path $vsRoot 'VC\Auxiliary\Build\vcvars64.bat')) }
    }
    return $null
}

# ---- synthetic projects: one template per kind, copied once per parallel build ----

function New-RustTemplate {
    param([string]$Dir)
    Write-TextFile (Join-Path $Dir 'Cargo.toml') "[package]`nname = `"bench`"`nversion = `"0.1.0`"`nedition = `"2021`"`n`n[lib]`npath = `"src/lib.rs`"`n"
    $lib = New-Object System.Text.StringBuilder
    for ($m = 0; $m -lt 200; $m++) {
        [void]$lib.AppendLine('pub mod m' + $m + ';')
        $body = New-Object System.Text.StringBuilder
        for ($f = 0; $f -lt 40; $f++) {
            [void]$body.AppendLine('pub fn f' + $f + '(x: u64) -> u64 { let mut a = x.wrapping_mul(' + ($m + 3) + '); for i in 0..16u64 { a = a.rotate_left(5) ^ i.wrapping_add(' + ($f + 7) + '); } a }')
        }
        Write-TextFile (Join-Path $Dir ('src\m' + $m + '.rs')) $body.ToString()
    }
    Write-TextFile (Join-Path $Dir 'src\lib.rs') $lib.ToString()
}

function New-DotnetTemplate {
    param([string]$Dir)
    New-Item -ItemType Directory -Path $Dir -Force | Out-Null
    $dotnet = (Get-Command dotnet.exe -ErrorAction Stop).Source
    Push-Location $Dir
    try { & $dotnet new classlib --name Bench --output . --no-restore | Out-Null } finally { Pop-Location }
    if ($LASTEXITCODE -ne 0) { throw 'dotnet new classlib failed.' }
    for ($n = 0; $n -lt 300; $n++) {
        $s = New-Object System.Text.StringBuilder
        [void]$s.AppendLine('namespace Bench.G' + $n + ' {')
        [void]$s.AppendLine('  public static class C' + $n + ' {')
        for ($f = 0; $f -lt 30; $f++) {
            [void]$s.AppendLine('    public static long F' + $f + '(long x) { long a = x * ' + ($n + 3) + '; for (int k = 0; k < 16; k++) { a = (a << 5) ^ (a >> 3) ^ (k + ' + ($f + 7) + '); } return a; }')
        }
        [void]$s.AppendLine('  }')
        [void]$s.AppendLine('}')
        Write-TextFile (Join-Path $Dir ('G' + $n + '.cs')) $s.ToString()
    }
}

function New-CppTemplate {
    param([string]$Dir)
    $list = New-Object System.Text.StringBuilder
    [void]$list.AppendLine('cmake_minimum_required(VERSION 3.20)')
    [void]$list.AppendLine('project(bench CXX)')
    [void]$list.AppendLine('add_library(bench STATIC')
    for ($n = 0; $n -lt 400; $n++) {
        [void]$list.AppendLine('  src/u' + $n + '.cpp')
        $b = New-Object System.Text.StringBuilder
        [void]$b.AppendLine('#include <vector>')
        [void]$b.AppendLine('#include <string>')
        [void]$b.AppendLine('#include <algorithm>')
        for ($f = 0; $f -lt 20; $f++) {
            [void]$b.AppendLine('long u' + $n + '_f' + $f + '(long x) { std::vector<long> v(64); for (long k = 0; k < 64; ++k) v[k] = x * ' + ($n + 3) + ' + k + ' + $f + '; std::sort(v.begin(), v.end()); return v[7]; }')
        }
        Write-TextFile (Join-Path $Dir ('src\u' + $n + '.cpp')) $b.ToString()
    }
    [void]$list.AppendLine(')')
    Write-TextFile (Join-Path $Dir 'CMakeLists.txt') $list.ToString()
}

# ---- one build: the command, how to touch files, how to run it in its folder ----

function Get-BuildPlan {
    param([string]$Kind, [string]$Dir, [string]$Id, [hashtable]$Tools)
    switch ($Kind) {
        'rust' {
            # The target folder is the sandbox's own cargo-target (local), like a real Rust build here.
            $cmd = '"' + $Tools.cargo + '" build --manifest-path "' + $Dir + '\Cargo.toml"'
            return @{ Command = $cmd; Touch = @('src\m1.rs', 'src\m2.rs', 'src\m3.rs', 'src\m4.rs', 'src\m5.rs') }
        }
        'dotnet' {
            $cmd = '"' + $Tools.dotnet + '" build "' + $Dir + '\Bench.csproj" -nologo -v:q -m'
            return @{ Command = $cmd; Touch = @('G1.cs', 'G2.cs', 'G3.cs', 'G4.cs', 'G5.cs') }
        }
        'cpp' {
            $build = $Dir + '\build'
            if ($Tools.vcvars) {
                $cmd = 'call "' + $Tools.vcvars + '" >nul && "' + $Tools.cmake + '" -S "' + $Dir + '" -B "' + $build + '" -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_COMPILER=cl >nul && "' + $Tools.cmake + '" --build "' + $build + '"'
            }
            else {
                $cmd = '"' + $Tools.cmake + '" -S "' + $Dir + '" -B "' + $build + '" -G Ninja -DCMAKE_BUILD_TYPE=Release -DCMAKE_CXX_COMPILER=g++ >nul && "' + $Tools.cmake + '" --build "' + $build + '"'
            }
            return @{ Command = $cmd; Touch = @('src\u1.cpp', 'src\u2.cpp', 'src\u3.cpp', 'src\u4.cpp', 'src\u5.cpp') }
        }
    }
}

# ---- sampling ----

$compilerNames = @('cl', 'cc1plus', 'rustc', 'csc', 'VBCSCompiler')

function Get-PressureHeld {
    # run\pressure.json sits beside the budget file (SANDBOX_BUDGET_FILE). Counts what it says is held.
    if (-not $env:SANDBOX_BUDGET_FILE) { return 0 }
    $file = Join-Path (Split-Path -Parent $env:SANDBOX_BUDGET_FILE) 'pressure.json'
    if (-not (Test-Path -LiteralPath $file)) { return 0 }
    try {
        $j = Get-Content -LiteralPath $file -Raw | ConvertFrom-Json
        $n = 0
        foreach ($name in @('held', 'holds', 'gateHeld')) {
            $v = $j.PSObject.Properties[$name]
            if ($v -and $v.Value -is [ValueType]) { $n = [Math]::Max($n, [int]$v.Value) }
            elseif ($v -and $v.Value -is [System.Array]) { $n = [Math]::Max($n, $v.Value.Count) }
        }
        return $n
    }
    catch { return 0 }
}

function Get-GovernorLineCount {
    $n = 0
    foreach ($f in @(Get-ChildItem -Path $memoryLogs -ErrorAction SilentlyContinue)) {
        $n += @(Select-String -Path $f.FullName -Pattern 'governor:' -SimpleMatch -ErrorAction SilentlyContinue).Count
    }
    return $n
}

function Measure-ShareWrite {
    param([string]$Dir)
    $file = Join-Path $Dir ('.latency-' + [guid]::NewGuid().ToString('N'))
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    try {
        [System.IO.File]::WriteAllBytes($file, (New-Object byte[] 4096))
        $sw.Stop()
        Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
        return $sw.Elapsed.TotalMilliseconds
    }
    catch { return -1 }
}

function Get-Sample {
    $os = Get-CimInstance Win32_OperatingSystem
    $limitMb = [math]::Round($os.TotalVirtualMemorySize / 1024)
    $freeMb = [math]::Round($os.FreeVirtualMemory / 1024)
    $page = Get-CimInstance Win32_PageFileUsage -ErrorAction SilentlyContinue | Select-Object -First 1
    $cpu = (Get-Counter '\Processor(_Total)\% Processor Time' -ErrorAction SilentlyContinue).CounterSamples[0].CookedValue
    $compilers = @(Get-Process -Name $compilerNames -ErrorAction SilentlyContinue).Count
    return [pscustomobject]@{
        commitPct   = if ($limitMb -gt 0) { [math]::Round(100 * ($limitMb - $freeMb) / $limitMb, 1) } else { 0 }
        commitLimit = $limitMb
        ramAvailMb  = [math]::Round($os.FreePhysicalMemory / 1024)
        pageFileMb  = if ($page) { [int]$page.AllocatedBaseSize } else { 0 }
        cpuPct      = [math]::Round($cpu, 1)
        compilers   = $compilers
    }
}

# ---- run N builds at once and watch them ----

function Invoke-Wave {
    param([string]$Kind, [string]$Loc, [object[]]$Builds, [string]$Phase, [string]$ShareDir)
    $govBefore = Get-GovernorLineCount
    $procs = @()
    foreach ($b in $Builds) {
        if ($Phase -eq 'incremental') {
            foreach ($rel in $b.Plan.Touch) {
                Add-Content -LiteralPath (Join-Path $b.Dir $rel) -Value ("`n// touched " + [guid]::NewGuid().ToString('N')) -Encoding UTF8
            }
        }
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $env:ComSpec
        $psi.Arguments = '/d /c "' + $b.Plan.Command + ' > "' + $b.Log + '" 2>&1"'
        $psi.WorkingDirectory = $b.Dir
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $sw = [System.Diagnostics.Stopwatch]::StartNew()
        $procs += [pscustomobject]@{ Process = [System.Diagnostics.Process]::Start($psi); Watch = $sw; Wall = $null; Exit = $null }
    }
    $samples = New-Object System.Collections.ArrayList
    $latencies = New-Object System.Collections.ArrayList
    $held = 0
    $tick = 0
    while (@($procs | Where-Object { $null -eq $_.Wall }).Count -gt 0) {
        $s = Get-Sample    # takes about a second (the counter), which paces the loop
        [void]$samples.Add($s)
        if ($tick % 5 -eq 0 -and $ShareDir) { [void]$latencies.Add((Measure-ShareWrite $ShareDir)) }
        $held = [Math]::Max($held, (Get-PressureHeld))
        foreach ($p in $procs) {
            if ($null -eq $p.Wall -and $p.Process.HasExited) {
                $p.Watch.Stop()
                $p.Wall = $p.Watch.Elapsed.TotalSeconds
                $p.Exit = $p.Process.ExitCode
            }
        }
        $tick++
    }
    $walls = @($procs | ForEach-Object { $_.Wall } | Sort-Object)
    $median = $walls[[int][Math]::Floor(($walls.Count - 1) / 2)]
    return [pscustomobject]@{
        kind          = $Kind
        location      = $Loc
        phase         = $Phase
        parallel      = $Builds.Count
        wallMedianS   = [math]::Round($median, 1)
        wallMaxS      = [math]::Round(($walls | Select-Object -Last 1), 1)
        walls         = @($walls | ForEach-Object { [math]::Round($_, 1) })
        exitCodes     = @($procs | ForEach-Object { $_.Exit })
        failures      = @($procs | Where-Object { $_.Exit -ne 0 }).Count
        peakCommitPct = ($samples | Measure-Object commitPct -Maximum).Maximum
        minRamAvailMb = ($samples | Measure-Object ramAvailMb -Minimum).Minimum
        peakPageFileMb = ($samples | Measure-Object pageFileMb -Maximum).Maximum
        peakCpuPct    = ($samples | Measure-Object cpuPct -Maximum).Maximum
        meanCpuPct    = [math]::Round(($samples | Measure-Object cpuPct -Average).Average, 1)
        peakCompilers = ($samples | Measure-Object compilers -Maximum).Maximum
        holds         = $held
        governorLines = (Get-GovernorLineCount) - $govBefore
        maxShareMs    = if ($latencies.Count -gt 0) { [math]::Round(($latencies | Measure-Object -Maximum).Maximum, 1) } else { $null }
        survived      = $true
    }
}

# ---- main ----

$tools = @{
    cargo  = (Get-Command cargo.exe -ErrorAction SilentlyContinue).Source
    dotnet = (Get-Command dotnet.exe -ErrorAction SilentlyContinue).Source
    cmake  = (Get-Command cmake.exe -ErrorAction SilentlyContinue).Source
    vcvars = Find-VcVars
}
$cppNote = $null
if ($Kinds -contains 'cpp') {
    if (-not $tools.cmake -or -not (Get-Command ninja.exe -ErrorAction SilentlyContinue)) { Write-Warning 'cmake or ninja is missing: C++ is skipped.'; $Kinds = @($Kinds | Where-Object { $_ -ne 'cpp' }) }
    elseif ($tools.vcvars) { $cppNote = 'cl (Visual Studio)' }
    elseif (Get-Command g++.exe -ErrorAction SilentlyContinue) { $cppNote = 'g++ (MinGW)' }
    else { Write-Warning 'No cl and no g++: C++ is skipped.'; $Kinds = @($Kinds | Where-Object { $_ -ne 'cpp' }) }
}
if ($Kinds -contains 'rust' -and -not $tools.cargo) { Write-Warning 'cargo is missing: Rust is skipped.'; $Kinds = @($Kinds | Where-Object { $_ -ne 'rust' }) }
if ($Kinds -contains 'dotnet' -and -not $tools.dotnet) { Write-Warning 'dotnet is missing: dotnet is skipped.'; $Kinds = @($Kinds | Where-Object { $_ -ne 'dotnet' }) }
if ($Kinds.Count -eq 0) { throw 'Nothing to run.' }

$os0 = Get-CimInstance Win32_OperatingSystem
$cpuCount = (Get-CimInstance Win32_ComputerSystem).NumberOfLogicalProcessors
$header = [pscustomobject]@{
    time         = (Get-Date).ToString('o')
    processors   = $cpuCount
    ramMb        = [math]::Round($os0.TotalVisibleMemorySize / 1024)
    commitLimitMb = [math]::Round($os0.TotalVirtualMemorySize / 1024)
    parallel     = $Parallel
    cppCompiler  = $cppNote
    budget       = if ($env:SANDBOX_BUDGET_FILE -and (Test-Path -LiteralPath $env:SANDBOX_BUDGET_FILE)) { Get-Content -LiteralPath $env:SANDBOX_BUDGET_FILE -Raw | ConvertFrom-Json } else { $null }
}
Write-Host ('{0} processors, {1} MB RAM, {2} parallel builds per kind' -f $header.processors, $header.ramMb, $Parallel)

$results = New-Object System.Collections.ArrayList
$templates = Join-Path $env:TEMP ('parity-bench-templates-' + $stamp)
try {
    foreach ($kind in $Kinds) {
        Write-Host ('Generating the ' + $kind + ' project...')
        $tdir = Join-Path $templates $kind
        switch ($kind) {
            'rust' { New-RustTemplate $tdir }
            'dotnet' { New-DotnetTemplate $tdir }
            'cpp' { New-CppTemplate $tdir }
        }
    }
    foreach ($loc in $locations) {
        $root = $roots[$loc]
        $shareDir = $null
        if ($loc -eq 'share') { $shareDir = $root }
        foreach ($kind in $Kinds) {
            $builds = @()
            for ($i = 0; $i -lt $Parallel; $i++) {
                $id = $kind + '-' + $i
                $dir = Join-Path $root $id
                if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
                New-Item -ItemType Directory -Path $dir -Force | Out-Null
                Copy-Item -Path (Join-Path (Join-Path $templates $kind) '*') -Destination $dir -Recurse -Force
                $plan = Get-BuildPlan -Kind $kind -Dir $dir -Id $id -Tools $tools
                $builds += [pscustomobject]@{ Dir = $dir; Plan = $plan; Log = (Join-Path $dir 'build.log') }
            }
            foreach ($phase in @('cold', 'incremental')) {
                Write-Host ('  ' + $kind + ' on ' + $loc + ' (' + $phase + ', ' + $Parallel + ' at once)...')
                $r = Invoke-Wave -Kind $kind -Loc $loc -Builds $builds -Phase $phase -ShareDir $shareDir
                [void]$results.Add($r)
            }
            Start-Sleep -Seconds 2
            Remove-Item -LiteralPath (Join-Path $root '*') -Recurse -Force -ErrorAction SilentlyContinue
        }
        if ($loc -eq 'share' -and (Test-Path -LiteralPath $root)) { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
finally {
    if (Test-Path -LiteralPath $templates) { Remove-Item -LiteralPath $templates -Recurse -Force -ErrorAction SilentlyContinue }
    foreach ($loc in $locations) {
        if ($roots[$loc] -and (Test-Path -LiteralPath $roots[$loc])) { Remove-Item -LiteralPath $roots[$loc] -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
$out = [pscustomobject]@{ machine = $header; results = @($results) }
[System.IO.File]::WriteAllText($resultFile, ($out | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))

$results | Format-Table kind, location, phase, parallel, wallMedianS, wallMaxS, failures, peakCommitPct, peakPageFileMb, meanCpuPct, peakCompilers, holds, governorLines, maxShareMs, survived -AutoSize
Write-Host ('Saved ' + $resultFile)
