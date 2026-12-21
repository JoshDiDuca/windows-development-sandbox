#Requires -Version 5.1
# Prints the command line of every running dotnet.exe, one per line (guest/builddisk/build-disk.ts: does one of them
# run a build? tasklist cannot show command lines). Line breaks inside a command line become spaces.
$ErrorActionPreference = 'Stop'

# A script that returns nothing is a dotnet without a readable command line: the caller sees no lines.
Get-CimInstance Win32_Process -Filter "Name = 'dotnet.exe'" | ForEach-Object {
    if ($_.CommandLine) { ($_.CommandLine -replace '[\r\n]+', ' ') }
}
