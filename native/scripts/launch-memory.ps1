#Requires -Version 5.1
# Prints what this PC can hand to a starting sandbox as JSON: { freeZeroMb, standbyMb, availableMb, vmRunning, waitedMs, top }.
# freeZeroMb is the free and zero page lists, standbyMb the cache Windows can take back, vmRunning says a Windows
# Sandbox VM (vmmemSandbox or vmmemWindowsSandbox, by Windows build) still holds memory, top the biggest programs by private bytes. Read-only.
# -SettleSeconds N: first wait (checking twice a second, at most N seconds) until the VM of a sandbox that just closed
#   has gone, then read the memory once, so one run does the waiting and the reading.
# -NoCim: only the programs (top), no memory numbers (the caller has them): the low-memory log line.
# Used by host/launch/launch-memory.ts before the sandbox is sized and for the memory log.
param([int]$Top = 5, [int]$SettleSeconds = 0, [switch]$NoCim)
$ErrorActionPreference = 'Stop'

$mb = 1MB
$vmNames = 'vmmemSandbox', 'vmmemWindowsSandbox'
$waited = 0
if ($SettleSeconds -gt 0) {
    $clock = [System.Diagnostics.Stopwatch]::StartNew()
    $limit = [math]::Min($SettleSeconds, 120) * 1000
    while ((Get-Process -Name $vmNames -ErrorAction SilentlyContinue) -and $clock.ElapsedMilliseconds -lt $limit) {
        Start-Sleep -Milliseconds 500
    }
    if ($clock.ElapsedMilliseconds -ge 1000) {
        # The VM is gone: its memory is handed back a moment later.
        Start-Sleep -Milliseconds 1000
    }
    $waited = [int64]$clock.ElapsedMilliseconds
}

$result = [ordered]@{
    freeZeroMb  = [int64]0
    standbyMb   = [int64]0
    availableMb = [int64]0
    vmRunning   = [bool](Get-Process -Name $vmNames -ErrorAction SilentlyContinue)
    waitedMs    = [int64]$waited
}
if (-not $NoCim) {
    $mem = Get-CimInstance -ClassName Win32_PerfFormattedData_PerfOS_Memory
    $standby = [int64]$mem.StandbyCacheNormalPriorityBytes + [int64]$mem.StandbyCacheReserveBytes + [int64]$mem.StandbyCacheCoreBytes
    $result['freeZeroMb'] = [int64][math]::Floor([int64]$mem.FreeAndZeroPageListBytes / $mb)
    $result['standbyMb'] = [int64][math]::Floor($standby / $mb)
    $result['availableMb'] = [int64][math]::Floor([int64]$mem.AvailableBytes / $mb)
}
$rows = @()
try {
    $rows = @(Get-Process -ErrorAction Stop |
            Group-Object -Property ProcessName |
            ForEach-Object { [pscustomobject]@{ name = $_.Name; mb = [int64][math]::Floor((($_.Group | Measure-Object -Property PrivateMemorySize64 -Sum).Sum) / $mb) } } |
            Sort-Object -Property mb -Descending |
            Select-Object -First ([math]::Max(0, [math]::Min($Top, 10))))
} catch {
    # The list is a courtesy: the memory numbers stand without it.
}
$result['top'] = $rows
ConvertTo-Json -Compress -Depth 4 -InputObject $result
