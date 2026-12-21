#Requires -Version 5.1
# The account signed in at this PC's console (DOMAIN\user, one line; empty when nobody is signed in or it cannot be
# read). An elevated window of another account (over-the-shoulder admin) is not that user.
$ErrorActionPreference = 'Stop'
try { $name = (Get-CimInstance Win32_ComputerSystem).UserName; if ($name) { [string]$name } } catch { }
