#Requires -Version 5.1
# Prints a file's ProductVersion (e.g. 14.50.35719.0); prints nothing when it has none
# (guest/toolchains/native/vcruntime.ts: which Visual C++ runtime installer is the newest).
param([Parameter(Mandatory = $true)][string]$Path)
$ErrorActionPreference = 'Stop'

(Get-Item -LiteralPath $Path).VersionInfo.ProductVersion
