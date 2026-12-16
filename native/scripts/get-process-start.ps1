#Requires -Version 5.1
# When a process started, as UTC ticks on one line (empty when no such process). The watcher records it in its pid file
# so a reused process id is not taken for the watcher.
param(
    [Parameter(Mandatory = $true)][int]$ProcessId
)
$ErrorActionPreference = 'Stop'
$p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
if ($p) { [string]$p.StartTime.ToUniversalTime().Ticks }
