#Requires -Version 5.1
# Prints every display adapter as Name<TAB>AdapterRAM<TAB>PNPDeviceID, one per line (guest/toolchains/native/mesa.ts:
# is there a real GPU, and which one should programs get?).
$ErrorActionPreference = 'Stop'

Get-CimInstance Win32_VideoController | ForEach-Object { '{0}{3}{1}{3}{2}' -f $_.Name, $_.AdapterRAM, $_.PNPDeviceID, "`t" }
