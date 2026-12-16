@echo off
rem Runs first at logon, INSIDE the disposable sandbox only (the host PC is never touched).
rem Lets the sandbox's own tools run without "Open File - Security Warning", SmartScreen, script-policy or UAC prompts.
rem The security boundary is Windows Sandbox itself plus workspace-only write access and the LAN block; these prompts add
rem nothing inside a throwaway VM except interruptions.
rem Every registry setting is in trust.reg (one import instead of ~27 reg.exe runs before the window opens).
reg import "%~dp0trust.reg" >nul 2>&1
rem ShellExecute skips the zone check altogether (the machine-wide value is in trust.reg; this takes effect now).
set "SEE_MASK_NOZONECHECKS=1"
rem "Windows Defender Firewall has blocked some features of this app" pops up whenever a program (node, a dev server,
rem the session host) listens on the network. Inbound stays blocked, just silently; the attach rule lets this PC in.
netsh advfirewall set allprofiles settings inboundusernotification disable >nul 2>&1
exit /b 0
