#Requires -Version 5.1
# Prints the command line and the executable path of every running process (ProcCwd.exe adds the working folders), one per line (guest/hygiene/
# worktree-tidy.ts: is a program still working inside a worktree that is about to be removed?). Line breaks inside a
# command line become spaces. A program without a readable command line or path prints nothing for it.
$ErrorActionPreference = 'Stop'

Get-CimInstance Win32_Process | ForEach-Object {
    if ($_.CommandLine) { ($_.CommandLine -replace '[\r\n]+', ' ') }
    if ($_.ExecutablePath) { $_.ExecutablePath }
}
