#Requires -Version 5.1
# Prints what this PC can hand to a starting sandbox as JSON: { freeZeroMb, standbyMb, availableMb, vmRunning, top }.
# freeZeroMb is the free and zero page lists, standbyMb the cache Windows can take back, vmRunning says a Windows
# Sandbox VM (vmmemWindowsSandbox) still holds memory, top the biggest programs by private bytes. Read-only.
# Used by host/launch/launch-memory.ts before the sandbox is sized and for the memory log.
param([int]$Top = 5)
$ErrorActionPreference = 'Stop'

$mem = Get-CimInstance -ClassName Win32_PerfFormattedData_PerfOS_Memory
$mb = 1MB
$standby = [int64]$mem.StandbyCacheNormalPriorityBytes + [int64]$mem.StandbyCacheReserveBytes + [int64]$mem.StandbyCacheCoreBytes
$result = [ordered]@{
    freeZeroMb  = [int64][math]::Floor([int64]$mem.FreeAndZeroPageListBytes / $mb)
    standbyMb   = [int64][math]::Floor($standby / $mb)
    availableMb = [int64][math]::Floor([int64]$mem.AvailableBytes / $mb)
    vmRunning   = [bool](Get-Process -Name 'vmmemWindowsSandbox' -ErrorAction SilentlyContinue)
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
