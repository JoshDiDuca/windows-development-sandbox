# windows-development-sandbox installer. Run it in PowerShell:
#   irm https://github.com/JoshDiDuca/windows-development-sandbox/releases/latest/download/install.ps1 | iex
# It asks "1) Just me  2) Everyone on this PC (needs admin)", checks this PC can run Windows Sandbox (and offers to turn
# the feature on), then installs the tool with a private Node.js used only by it (nothing else is installed system-wide).
# With options (the file is run as a script block, since irm | iex cannot pass options):
#   & ([scriptblock]::Create((irm https://github.com/JoshDiDuca/windows-development-sandbox/releases/latest/download/install.ps1))) -Scope AllUsers -AutoUpdate
#   -Scope CurrentUser|AllUsers   Where to install (env WDS_SCOPE). AllUsers needs an admin PowerShell.
#   -AutoUpdate / -NoAutoUpdate   Install new versions by itself (env WDS_AUTOUPDATE=1 / 0); asked once when neither is given.
#   -AddUsers a,b                 AllUsers: also put these Windows users in the group "Agent Sandbox Users" (env WDS_ADDUSERS).
#   -Share / -NoShare             AllUsers: let the group use a sandbox you start, or not (env WDS_SHARE=1 / 0); asked
#                                 once when neither is given.
#   -ContainedStorageHelper / -NoContainedStorageHelper
#                                 AllUsers: install the storage helper (the Windows service AgentSandboxStorage), so
#                                 contained storage mounts its disk image without a permission prompt each time, or remove
#                                 it (env WDS_STORAGEHELPER=1 / 0); asked once when neither is given (default no).
#   -Uninstall [-RemoveData]      Remove the program (and, with -RemoveData, the saved data, after you type DELETE; or
#                                 pass -Confirm:$false). Env WDS_UNINSTALL=1, WDS_REMOVEDATA=1.
#   -Version x.y.z                Install this release instead of the latest, also an older one than the installed one
#                                 (env WDS_VERSION). Your saved data is never touched.
#   -StartMenuShortcut            Also make a Start menu shortcut (env WDS_SHORTCUT=1). Off by default: some antivirus
#                                 tools (Malwarebytes: "Trojan.Loader") flag a shortcut that starts a command script.
# Rescue (also run by <root>\bin\sandbox-rescue.cmd, from <root>\rescue\install.ps1; needs no installed version to work):
#   -List                         Print the versions there are (GitHub, plus the installed ones) and stop.
#   -Pick                         Choose a version from that list, then install it.
#   -Rollback                     Go back to the version before this one (the one an update replaced, else the newest
#                                 installed one below it). Works offline when that version is installed.
#   -Rescue                       Only switch versions: no Windows checks, no Node download, no machine setup, no
#                                 doctor. Implied by -List, -Pick and -Rollback. Exit code 0 done, 1 failed, 2 needs admin.
#   -Reinstall                    Download the chosen version again even when it is installed.
#   -Yes                          Answer the questions with their default (the settings question: yes). It takes only
#                                 "take the refused settings out of config.json"; running on the built-in defaults is
#                                 never answered by -Yes.
#   -Force                        Go back to an older version even while a sandbox runs (an older version may not
#                                 read what the running one wrote).
#   -Settings                     Only your settings, for the version that runs: copy, check and offer a way out. No
#                                 admin needed; for an install for everyone, each user runs it.
#   -UserDir <folder>             Where your settings are (default: env AGENT_SANDBOX_HOME, else ~\.agent-sandbox).
# A switch to a version below the newest release turns automatic updates off (a hold, kept in <root>\hold.json) until
# you update; installing the newest ends the hold and puts automatic updates back as they were. Before every switch
# config.json and migrations.json are copied to <user folder>\backups\versions\.
# rescue-generation: 3
# If an upgrade fails after it started changing the install, the previous version is put back (pointers and commands),
# automatic updates are switched off (and the scheduled task removed for AllUsers) and the message says so.
# Other environment variables: WDS_PACKAGE (install this tgz or URL instead of the latest release), WDS_SHA256 (its
# checksum), WDS_ALLOW_UNVERIFIED=1 (install a release GitHub lists no checksum for), WDS_INSTALL_ROOT (CurrentUser: the
# install folder, default %LOCALAPPDATA%\WindowsDevelopmentSandbox).
# The release package must match the SHA-256 GitHub lists for it; with none listed the install is refused.
# Windows PowerShell 5.1 compatible. The work runs in a script block so `return` never closes the user's window under iex.
[CmdletBinding(SupportsShouldProcess = $true, ConfirmImpact = 'High')]
param(
  # '' is allowed so that a missing WDS_SCOPE is not an error when this file is run with iex (it checks defaults too).
  [ValidateSet('', 'CurrentUser', 'AllUsers')][string]$Scope = $env:WDS_SCOPE,
  [switch]$AutoUpdate,
  [switch]$NoAutoUpdate,
  [string[]]$AddUsers,
  [switch]$Share,
  [switch]$NoShare,
  [switch]$ContainedStorageHelper,
  [switch]$NoContainedStorageHelper,
  [switch]$Uninstall,
  [switch]$RemoveData,
  # An exact release to install (also an older one than the installed version); empty: the latest.
  [ValidatePattern('^(\d+\.\d+\.\d+)?$')][string]$Version = $env:WDS_VERSION,
  [switch]$StartMenuShortcut,
  [switch]$List,
  [switch]$Pick,
  [switch]$Rollback,
  [switch]$Rescue,
  [switch]$Reinstall,
  [switch]$Yes,
  [switch]$Force,
  [switch]$Settings,
  [string]$UserDir,
  # Test aid: prints the text of one shim as kind:name:target (cmd:sandbox:dist/bin/sandbox.js) and stops.
  [string]$PrintShim
)
& {
  # Not 'Stop': Windows PowerShell 5.1 would turn warnings on stderr into fatal errors.
  $ErrorActionPreference = 'Continue'
  $repo = 'JoshDiDuca/windows-development-sandbox'
  $packageName = 'windows-development-sandbox'
  $groupName = 'Agent Sandbox Users'
  $feature = 'Containers-DisposableClientVM'
  $enableCommand = "Enable-WindowsOptionalFeature -Online -FeatureName $feature -All -NoRestart"
  $powershellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
  $interactive = [Environment]::UserInteractive -and -not [Console]::IsInputRedirected
  $problems = New-Object System.Collections.Generic.List[string]
  $rebootNeeded = $false
  # The oldest release this installer can put in place: older ones cannot print --version --short.
  $OldestInstallable = '1.7.0'
  # Rescue mode only switches versions. Its exit code is read after this block (a script run by file only).
  $isRescue = [bool]($Rescue -or $List -or $Pick -or $Rollback -or $Settings)
  $script:WdsRescue = $isRescue
  $script:WdsExit = 0
  $script:SettingsOwner = $null

  function Step($text) { Write-Host ''; Write-Host "== $text" -ForegroundColor Cyan }
  function Ok($text) { Write-Host "   OK      $text" -ForegroundColor Green }
  function Warn($text) { Write-Host "   WARNING $text" -ForegroundColor Yellow }
  function Problem($text) { Write-Host "   PROBLEM $text" -ForegroundColor Red; $problems.Add([string]$text); if ($isRescue -and $script:WdsExit -eq 0) { $script:WdsExit = 1 } }
  function Ask($question) {
    if (-not $interactive) { return $false }
    $reply = Read-Host "   $question [y/N]"
    return $reply -match '^(y|yes)$'
  }
  function Ask-Yes($question) {
    # Default yes: -Yes takes it without asking; with no terminal the answer is no.
    if ($Yes) { return $true }
    if (-not $interactive) { return $false }
    $reply = Read-Host "   $question [Y/n]"
    return $reply -notmatch '^(n|no)$'
  }
  function Test-Admin {
    $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  }
  function Refresh-Path {
    # Keep what this session already had and add what installers registered.
    $pathParts = @($env:Path -split ';') + @([Environment]::GetEnvironmentVariable('Path', 'Machine') -split ';') + @([Environment]::GetEnvironmentVariable('Path', 'User') -split ';')
    $env:Path = ($pathParts | Where-Object { $_ } | Select-Object -Unique) -join ';'
  }
  function Remove-Inside($path, $root) {
    # The only deletes in this script: a folder this script made, never anything outside the folder it was given.
    $full = [IO.Path]::GetFullPath($path).TrimEnd('\')
    $base = [IO.Path]::GetFullPath($root).TrimEnd('\')
    if (-not $full.StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "refusing to delete $full (not inside $base)" }
    if (Test-Path -LiteralPath $full) { Remove-Item -LiteralPath $full -Recurse -Force -ErrorAction SilentlyContinue }
  }
  function Write-TextAtomic($path, $text, $encoding) {
    # Written next to the target, then renamed over it: a reader sees the old file or the new one, never half of one.
    New-Item -ItemType Directory -Force (Split-Path -Parent $path) | Out-Null
    $temp = $path + '.tmp-' + [guid]::NewGuid().ToString('N')
    [IO.File]::WriteAllText($temp, $text, $encoding)
    Move-Item -LiteralPath $temp -Destination $path -Force
  }
  function Write-AsciiAtomic($path, $text) { Write-TextAtomic $path $text (New-Object Text.ASCIIEncoding) }
  function Write-JsonAtomic($path, $object) { Write-TextAtomic $path (($object | ConvertTo-Json -Depth 6) + "`r`n") (New-Object Text.UTF8Encoding($false)) }
  function Write-Pointer($path, $value, $pattern) {
    if ($value -notmatch $pattern) { throw "refusing to write '$value' to $path" }
    Write-AsciiAtomic $path ($value + "`r`n")
  }
  function Read-Pointer($path, $pattern) {
    try { $value = ([IO.File]::ReadAllText($path)).Trim() } catch { return $null }
    if ($value -match $pattern) { return $value }
    return $null
  }
  function Get-ShimText($kind, $name, $target) {
    # The same text as shimText() in src/host/install/shims.ts (a self-test compares them): change both together.
    if ($name -notmatch '^[a-z0-9][a-z0-9-]*$') { throw "$name is not a command name" }
    if ($target -notmatch '^[A-Za-z0-9_./-]+$' -or $target -match '\.\.') { throw "$target is not a program path inside the package" }
    if ($kind -eq 'sh') {
      return (@(
        '#!/bin/sh',
        '# Generated by windows-development-sandbox. Runs the version that active-version points to.',
        'root=$(cd "$(dirname "$0")/.." && pwd)',
        'node_version=$(tr -d "\r\n" < "$root/active-node")',
        'version=$(tr -d "\r\n" < "$root/active-version")',
        ('exec "$root/node/$node_version/node.exe" "$root/versions/$version/package/' + $target + '" "$@"'),
        ''
      ) -join "`n")
    }
    return (@(
      '@echo off',
      'setlocal',
      'set /p V=<"%~dp0..\active-version"',
      'set /p N=<"%~dp0..\active-node"',
      ('"%~dp0..\node\%N%\node.exe" "%~dp0..\versions\%V%\package\' + $target.Replace('/', '\') + '" %*'),
      ''
    ) -join "`r`n")
  }

  function Get-RescueShimText {
    # The same text as rescueShimText() in src/host/install/shims.ts (a self-test compares them): change both together.
    return (@(
      '@echo off',
      'rem Generated by windows-development-sandbox. Picks, installs or rolls back a version without running the installed one.',
      '"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0..\rescue\install.ps1" -Rescue %*',
      ''
    ) -join "`r`n")
  }

  if ($PrintShim -eq 'rescue') {
    [Console]::Out.Write((Get-RescueShimText))
    return
  }
  if ($PrintShim) {
    $parts = $PrintShim -split ':', 3
    $shimTarget = if ($parts.Count -ge 3) { $parts[2] } else { 'dist/bin/' + $parts[1] + '.js' }
    [Console]::Out.Write((Get-ShimText $parts[0] $parts[1] $shimTarget))
    return
  }

  # Environment fallbacks, for irm | iex where no options can be passed.
  if ($env:WDS_UNINSTALL -eq '1') { $Uninstall = [switch]$true }
  if ($env:WDS_REMOVEDATA -eq '1') { $RemoveData = [switch]$true }
  if ($env:WDS_AUTOUPDATE -eq '1') { $AutoUpdate = [switch]$true }
  if ($env:WDS_AUTOUPDATE -eq '0') { $NoAutoUpdate = [switch]$true }
  if ($env:WDS_SHARE -eq '1') { $Share = [switch]$true }
  if ($env:WDS_SHARE -eq '0') { $NoShare = [switch]$true }
  if ($env:WDS_STORAGEHELPER -eq '1') { $ContainedStorageHelper = [switch]$true }
  if ($env:WDS_STORAGEHELPER -eq '0') { $NoContainedStorageHelper = [switch]$true }
  if ($env:WDS_SHORTCUT -eq '1') { $StartMenuShortcut = [switch]$true }
  if ($env:WDS_ADDUSERS -and -not $AddUsers) { $AddUsers = @($env:WDS_ADDUSERS -split ',') }
  $usersToAdd = @($AddUsers | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })

  function Open-PathKey($machine) {
    if ($machine) { return [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey('SYSTEM\CurrentControlSet\Control\Session Manager\Environment') }
    return [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  }
  function Send-EnvironmentChange {
    # Tell running programs (Explorer, so new terminals) that the environment changed.
    try {
      Add-Type -Namespace WdsInstall -Name Native -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Auto)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint msg, System.UIntPtr wParam, string lParam, uint flags, uint timeout, out System.UIntPtr result);' -ErrorAction Stop
    } catch { }
    try {
      $ignored = [UIntPtr]::Zero
      [void][WdsInstall.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$ignored)
    } catch { Warn 'Open a new terminal (or sign out and in) to pick up the new PATH.' }
  }
  function Add-PathEntry($dir, $machine) {
    # Adds this one folder to the PATH (yours, or the whole PC's) and touches nothing else in it. The value is read and
    # written back unexpanded (so entries such as %USERPROFILE%\bin stay as they are), and a PATH that would get too
    # long is left alone.
    $key = Open-PathKey $machine
    try {
      $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      if (@($raw -split ';') | Where-Object { $_.TrimEnd('\') -ieq $dir.TrimEnd('\') }) { return }
      $new = if ($raw) { $raw.TrimEnd(';') + ';' + $dir } else { $dir }
      if ($new.Length -gt 32000) { Warn "Your PATH is too long to add $dir. Add it yourself in Settings > System > About > Advanced system settings > Environment Variables."; return }
      $kind = if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
      $key.SetValue('Path', $new, $kind)
    } finally { $key.Close() }
    Send-EnvironmentChange
  }
  function Remove-PathEntry($dir, $machine) {
    $key = Open-PathKey $machine
    try {
      $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      $kept = @($raw -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -ine $dir.TrimEnd('\') })
      if ($kept.Count -eq @($raw -split ';' | Where-Object { $_ }).Count) { return }
      $kind = if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
      $key.SetValue('Path', ($kept -join ';'), $kind)
    } finally { $key.Close() }
    Send-EnvironmentChange
  }
  function Remove-AgentCommands {
    # The agent commands (claude, codex ... forwarding files) sit in <data folder>/agent-commands, first on YOUR PATH.
    # After an uninstall their files would call a program that is gone, so the files this tool wrote (they carry the
    # marker) and the PATH entries that point at such a folder go too.
    $marker = 'windows-development-sandbox agent command'
    $key = Open-PathKey $false
    try {
      $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    } finally { $key.Close() }
    foreach ($entry in @($raw -split ';' | Where-Object { $_ -and $_.TrimEnd('\') -match '\\agent-commands$' })) {
      $folder = [Environment]::ExpandEnvironmentVariables($entry.TrimEnd('\'))
      if (Test-Path -LiteralPath $folder) {
        $ours = @(Get-ChildItem -LiteralPath $folder -File -Force -ErrorAction SilentlyContinue | Where-Object { Select-String -LiteralPath $_.FullName -SimpleMatch $marker -Quiet -ErrorAction SilentlyContinue })
        if ($ours.Count -eq 0) { continue }
        $ours | Remove-Item -Force -ErrorAction SilentlyContinue
        if (-not (Get-ChildItem -LiteralPath $folder -Force)) { Remove-Item -LiteralPath $folder -Force -ErrorAction SilentlyContinue }
      }
      Remove-PathEntry $entry $false
      Ok "agent commands removed ($folder)"
    }
  }
  function Set-Shortcut($file, $target) {
    New-Item -ItemType Directory -Force (Split-Path -Parent $file) | Out-Null
    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($file)
    $link.TargetPath = $target
    $link.Description = 'Windows Development Sandbox'
    $link.Save()
  }
  function Download-File($url, $file) {
    $ProgressPreference = 'SilentlyContinue'
    Invoke-WebRequest $url -OutFile $file -UseBasicParsing
  }
  function Test-Sha256($file, $expected) {
    return $expected -match '^[0-9a-fA-F]{64}$' -and (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ieq $expected
  }
  function Test-SandboxRunning { return [bool](Get-Process -Name 'WindowsSandbox*' -ErrorAction SilentlyContinue) }
  function Remove-StorageHelper($packageDir) {
    # The storage helper service (installs for everyone only): its own script stops it, dismounts what it mounted and
    # deletes it. A version without that script but a service left behind: stopped and deleted here. Nothing installed:
    # nothing to do.
    if (-not (Get-Service -Name 'AgentSandboxStorage' -ErrorAction SilentlyContinue) -and -not (Test-Path -LiteralPath (Join-Path $toolFolder 'helper'))) { return }
    $removeScript = if ($packageDir) { Join-Path $packageDir 'native\scripts\set-storage-helper.ps1' } else { $null }
    if ($removeScript -and (Test-Path -LiteralPath $removeScript)) {
      $removeOutput = & $powershellExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $removeScript -Remove -InstallRoot $toolFolder 2>&1 | Out-String
      if ($removeOutput.Trim()) { Write-Host "   $($removeOutput.Trim())" }
      if ($LASTEXITCODE -eq 0) { Ok 'storage helper removed' } else { Warn "Could not remove the storage helper service AgentSandboxStorage (exit $LASTEXITCODE)." }
    } elseif (Get-Service -Name 'AgentSandboxStorage' -ErrorAction SilentlyContinue) {
      Stop-Service -Name 'AgentSandboxStorage' -Force -ErrorAction SilentlyContinue
      & (Join-Path $env:SystemRoot 'System32\sc.exe') delete AgentSandboxStorage | Out-Null
      if ($LASTEXITCODE -eq 0) { Ok 'storage helper removed' } else { Warn "Could not delete the service AgentSandboxStorage (exit $LASTEXITCODE)." }
    }
  }
  function Stop-ProgramProcesses($targetVersion) {
    # Background processes of the program that run from this install's versions folder, other than the version being
    # switched to: the web UI (always: every sandbox it starts would be of the version being left) and a leftover
    # watcher (only when no Windows Sandbox runs: while one does, its watcher is still needed).
    $sandboxUp = Test-SandboxRunning
    $versionsPrefix = [regex]::Escape((Join-Path $toolFolder 'versions') + '\')
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | ForEach-Object {
      $line = [string]$_.CommandLine
      $isWeb = $line -match '\s_web(\s|$)'
      $isWatch = $line -match '\s_watch(\s|$)'
      if (-not ($isWeb -or $isWatch)) { return }
      $ranFrom = $null
      if ($line -match "$versionsPrefix(\d+\.\d+\.\d+)\\") { $ranFrom = $Matches[1] }
      $legacyWatch = $isWatch -and $line -match '(windows-development-sandbox|agent-sandbox)'
      if (-not $ranFrom -and -not $legacyWatch) { return }
      if ($ranFrom -and $targetVersion -and $ranFrom -eq $targetVersion) { return }
      if ($isWatch -and $sandboxUp) { return }
      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
      if ($isWeb) { Ok "Stopped the web UI (it ran $ranFrom). Start it again with: sandbox web start" } else { Ok "stopped a leftover background watcher (process $($_.ProcessId))" }
    }
  }

  # Rescue helpers: the release list, the update lock, the hold, the settings snapshot and probe, the rescue copy ---------
  function Get-ReleaseList {
    # Newest first: @{ version; date }. Nothing when the list cannot be had (offline, rate limit). WDS_RELEASES_FILE (a
    # test aid, read only with WDS_INSTALL_ROOT) is a JSON file { releases: [{ version, date }] } that only lists.
    $found = New-Object System.Collections.Generic.List[object]
    try {
      if ($env:WDS_INSTALL_ROOT -and $env:WDS_RELEASES_FILE) {
        $fixture = Get-Content -LiteralPath $env:WDS_RELEASES_FILE -Raw -ErrorAction Stop | ConvertFrom-Json
        foreach ($entry in @($fixture.releases)) { $found.Add(@{ version = [string]$entry.version; date = [string]$entry.date }) }
      } else {
        $page = Invoke-RestMethod "https://api.github.com/repos/$repo/releases?per_page=100" -UseBasicParsing -Headers @{ 'User-Agent' = 'windows-development-sandbox-installer' } -ErrorAction Stop
        foreach ($release in $page) {
          if ($release.draft -or $release.prerelease) { continue }
          if (-not @($release.assets | Where-Object { $_.name -match '^windows-development-sandbox-\d+\.\d+\.\d+\.tgz$' })) { continue }
          $tagVersion = ([string]$release.tag_name).TrimStart('v')
          if ($tagVersion -notmatch '^\d+\.\d+\.\d+$') { continue }
          $found.Add(@{ version = $tagVersion; date = ([string]$release.published_at).Substring(0, [math]::Min(10, ([string]$release.published_at).Length)) })
        }
      }
    } catch { return }
    $kept = @($found | Where-Object { $_.version -match '^\d+\.\d+\.\d+$' -and ([version]$_.version) -ge ([version]$OldestInstallable) })
    return @($kept | Sort-Object { [version]$_.version } -Descending)
  }
  function Get-InstalledVersions {
    $dir = Join-Path $toolFolder 'versions'
    if (-not (Test-Path -LiteralPath $dir)) { return @() }
    return @(Get-ChildItem -LiteralPath $dir -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'package\package.json')) } | ForEach-Object { $_.Name } | Sort-Object { [version]$_ })
  }
  function Read-JsonFile($file) {
    try { return (Get-Content -LiteralPath $file -Raw -ErrorAction Stop | ConvertFrom-Json) } catch { return $null }
  }
  function Get-PreviousVersion($current) {
    # What -Rollback goes back to: the version update-state.json says an update replaced, else the newest installed one
    # below the current one. Only an installed version counts.
    $installed = Get-InstalledVersions
    $updState = Read-JsonFile (Join-Path $toolFolder 'update-state.json')
    if ($updState -and "$($updState.previous)" -match '^\d+\.\d+\.\d+$' -and $installed -contains "$($updState.previous)" -and "$($updState.previous)" -ne $current) { return "$($updState.previous)" }
    if (-not $current) { return $null }
    $below = @($installed | Where-Object { ([version]$_) -lt ([version]$current) })
    if ($below.Count) { return $below[-1] }
    return $null
  }
  function Get-VersionRows($releases, $current) {
    # One row per version to choose from: previous, newest, running first, then the rest newest first. Installed ones
    # that GitHub does not list (or all of them, offline) are included.
    $installed = Get-InstalledVersions
    $previous = Get-PreviousVersion $current
    $newest = if ($releases -and $releases.Count) { $releases[0].version } else { $null }
    $dates = @{}
    foreach ($release in @($releases)) { $dates[$release.version] = $release.date }
    $all = @(@($releases | ForEach-Object { $_.version }) + $installed | Where-Object { $_ -and ([version]$_) -ge ([version]$OldestInstallable) } | Select-Object -Unique | Sort-Object { [version]$_ } -Descending)
    $built = foreach ($v in $all) {
      $marks = @()
      if ($installed -contains $v) { $marks += 'installed' }
      if ($v -eq $current) { $marks += 'running' }
      if ($v -eq $previous) { $marks += 'previous' }
      if ($v -eq $newest) { $marks += 'newest' }
      $priority = if ($v -eq $previous) { 0 } elseif ($v -eq $newest) { 1 } elseif ($v -eq $current) { 2 } else { 3 }
      [pscustomobject]@{ Version = $v; Date = $(if ($dates.ContainsKey($v)) { [string]$dates[$v] } else { '' }); Marks = ($marks -join ', '); Priority = $priority }
    }
    $ordered = @($built | Sort-Object @{ Expression = { $_.Priority } }, @{ Expression = { [version]$_.Version }; Descending = $true })
    return $ordered
  }
  function Write-VersionRows($rows, $limit) {
    $n = 0
    foreach ($row in $rows) {
      $n++
      if ($n -gt $limit) { Write-Host "  ... (type a version number for an older one)"; break }
      $text = ('{0,3}) {1,-8} {2,-10} {3}' -f $n, $row.Version, $row.Date, $row.Marks).TrimEnd()
      Write-Host "  $text"
    }
  }
  function Get-LockFile { return (Join-Path $toolFolder 'update.lock') }
  function Enter-UpdateLock {
    # The same file and format as update-lock.ts: { pid, at }. A lock younger than 15 minutes whose process lives stops us.
    $file = Get-LockFile
    $lockInfo = Read-JsonFile $file
    if ($lockInfo) {
      $age = $null
      try { $age = ((Get-Date).ToUniversalTime() - [datetime]::Parse([string]$lockInfo.at, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal)).TotalMinutes } catch { }
      $alive = [bool](Get-Process -Id ([int]$lockInfo.pid) -ErrorAction SilentlyContinue)
      if ($alive -and $null -ne $age -and $age -lt 15) { return $false }
    }
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    try {
      New-Item -ItemType Directory -Force $toolFolder | Out-Null
      $mine = '{"pid":' + $PID + ',"at":"' + (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') + '"}' + "`n"
      $stream = [IO.File]::Open($file, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
      try { $bytes = (New-Object Text.UTF8Encoding($false)).GetBytes($mine); $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Close() }
    } catch { return $false }
    return $true
  }
  function Exit-UpdateLock {
    $lockInfo = Read-JsonFile (Get-LockFile)
    if ($lockInfo -and [int]$lockInfo.pid -eq $PID) { Remove-Item -LiteralPath (Get-LockFile) -Force -ErrorAction SilentlyContinue }
  }
  function Test-SettingsOwner {
    # An elevated window of another account (over-the-shoulder admin) would copy and check the ADMIN's settings, not the
    # signed-in user's. Then the settings step is skipped and says so; sandbox-rescue -Settings does it as that user.
    if ($Settings -or $UserDir -or $env:AGENT_SANDBOX_HOME) { return $true }
    if ($null -ne $script:SettingsOwner) { return $script:SettingsOwner }
    $mine = $true
    try {
      $console = (Get-CimInstance Win32_ComputerSystem -ErrorAction Stop).UserName
      if ($console -and $console -ine "$env:USERDOMAIN\$env:USERNAME") { $mine = $false }
    } catch { }
    $script:SettingsOwner = $mine
    if (-not $mine) { Warn "Your settings were not copied or checked: this window runs as $env:USERDOMAIN\$env:USERNAME, not as the user signed in at this PC. Each user: sandbox-rescue -Settings" }
    return $mine
  }
  function Get-UserFolder {
    if ($UserDir) { return [IO.Path]::GetFullPath($UserDir) }
    if ($env:AGENT_SANDBOX_HOME) { return $env:AGENT_SANDBOX_HOME }
    return (Join-Path ([Environment]::GetFolderPath('UserProfile')) '.agent-sandbox')
  }
  function Test-IsLink($path) {
    if (-not (Test-Path -LiteralPath $path)) { return $false }
    return [bool]((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)
  }
  function Save-SettingsSnapshot($from, $to) {
    # config.json and migrations.json of your user folder are copied before every switch, so no version change can lose
    # them. The 20 newest snapshots are kept. Returns the snapshot folder, or $null when nothing could be saved.
    if (-not (Test-SettingsOwner)) { return $null }
    try {
      $user = Get-UserFolder
      if (Test-IsLink $user) { Warn "$user is a link; your settings were not copied."; return $null }
      $versionsBackups = Join-Path $user 'backups\versions'
      foreach ($part in @((Join-Path $user 'backups'), $versionsBackups)) { if (Test-IsLink $part) { Warn "$part is a link; your settings were not copied."; return $null } }
      $stamp = (Get-Date).ToString('yyyyMMddHHmmss')
      $fromName = if ($from) { $from } else { 'none' }
      $snapDir = Join-Path $versionsBackups "$fromName-to-$to-$stamp"
      New-Item -ItemType Directory -Force $snapDir | Out-Null
      $savedNames = @()
      foreach ($name in 'config.json', 'migrations.json') {
        $source = Join-Path $user $name
        if ((Test-Path -LiteralPath $source -PathType Leaf) -and -not (Test-IsLink $source)) { Copy-Item -LiteralPath $source -Destination (Join-Path $snapDir $name) -Force; $savedNames += $name }
      }
      $manifest = [ordered]@{ from = $fromName; to = $to; at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); files = @($savedNames) }
      Write-JsonAtomic (Join-Path $snapDir 'manifest.json') $manifest
      $old = @(Get-ChildItem -LiteralPath $versionsBackups -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending | Select-Object -Skip 20)
      foreach ($folder in $old) { if (-not (Test-IsLink $folder.FullName)) { Remove-Inside $folder.FullName $versionsBackups } }
      Ok "your settings are copied to $snapDir"
      return $snapDir
    } catch { Warn "Could not copy your settings first: $_"; return $null }
  }
  function Get-HoldFile { return (Join-Path $toolFolder 'hold.json') }
  function Save-Hold($hold) { Write-JsonAtomic (Get-HoldFile) ([ordered]@{ version = $hold.version; autoUpdateBefore = [bool]$hold.autoUpdateBefore; at = $hold.at; reason = $hold.reason; settingsAside = $hold.settingsAside; settingsPutHash = $hold.settingsPutHash }) }
  function Read-Hold {
    $raw = Read-JsonFile (Get-HoldFile)
    if (-not $raw -or "$($raw.version)" -notmatch '^\d+\.\d+\.\d+$') { return $null }
    return @{ version = "$($raw.version)"; autoUpdateBefore = [bool]$raw.autoUpdateBefore; at = "$($raw.at)"; reason = "$($raw.reason)"; settingsAside = $(if ($raw.settingsAside) { "$($raw.settingsAside)" } else { $null }); settingsPutHash = $(if ($raw.settingsPutHash) { "$($raw.settingsPutHash)" } else { $null }) }
  }
  function Get-FileSha($file) { return (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash }
  function Restore-AsideSettings($hold) {
    # Ending a hold: settings put aside for the old version come back, unless you changed them meanwhile. Never deleted.
    if (-not $hold -or -not $hold.settingsAside) { return }
    $userFolder = Get-UserFolder
    $config = Join-Path $userFolder 'config.json'
    $aside = $hold.settingsAside
    if (-not (Test-Path -LiteralPath $aside -PathType Leaf)) { return }
    # Only the owner of the settings puts them back. Another account (SYSTEM, another user) leaves a record that the
    # owner's next start (here, or in the program) completes.
    $prefix = ([IO.Path]::GetFullPath($userFolder)).TrimEnd('\') + '\'
    if (-not ([IO.Path]::GetFullPath($aside)).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
      Write-JsonAtomic (Join-Path (Split-Path -Parent $aside) 'restore-pending.json') ([ordered]@{ file = (Split-Path -Leaf $aside); settingsPutHash = $hold.settingsPutHash })
      Write-Host "   Your settings from before the downgrade are kept in $aside; their owner gets them back at the next start." -ForegroundColor Yellow
      return
    }
    $unchanged = $hold.settingsPutHash -and (Test-Path -LiteralPath $config -PathType Leaf) -and ((Get-FileSha $config) -ieq $hold.settingsPutHash)
    $absent = $hold.settingsPutHash -eq 'none' -and -not (Test-Path -LiteralPath $config)
    if ($unchanged -or $absent) {
      Copy-Item -LiteralPath $aside -Destination $config -Force
      Ok 'your settings from before the downgrade are back in config.json'
    } else {
      Write-Host "   Your settings from before the downgrade are in $aside; config.json has the ones you changed since." -ForegroundColor Yellow
    }
  }
  function Complete-PendingRestores {
    # Restores another account left for this user folder (see Restore-AsideSettings).
    $versionsRoot = Join-Path (Get-UserFolder) 'backups\versions'
    if (-not (Test-Path -LiteralPath $versionsRoot -PathType Container)) { return }
    foreach ($folder in @(Get-ChildItem -LiteralPath $versionsRoot -Directory -ErrorAction SilentlyContinue)) {
      if (Test-IsLink $folder.FullName) { continue }
      $marker = Join-Path $folder.FullName 'restore-pending.json'
      if (-not (Test-Path -LiteralPath $marker -PathType Leaf) -or (Test-IsLink $marker)) { continue }
      try {
        $pending = Read-JsonFile $marker
        $savedName = if ($pending -and $pending.file) { [string]$pending.file } else { 'config.newer.json' }
        # A plain file name in this folder: no separators, no "..".
        if ($pending -and $savedName -notmatch '[\\/:]' -and $savedName -ne '..' -and $savedName -ne '.') {
          Restore-AsideSettings @{ settingsAside = (Join-Path $folder.FullName $savedName); settingsPutHash = $(if ($pending.settingsPutHash) { [string]$pending.settingsPutHash } else { $null }) }
        }
        Remove-Item -LiteralPath $marker -Force -ErrorAction Stop
      } catch { Warn "Could not finish restoring your settings from ${folder}: $_" }
    }
  }
  function Get-RefusedKeys($text) {
    # Versions up to 1.38 say "  - git.attribution is not allowed here" (several joined with "; "); plain zod says
    # '  - git: Unrecognized key: "attribution"'. Both are read.
    $keys = @()
    foreach ($line in ($text -split "`r?`n")) {
      if ($line -notmatch '^  - ') { continue }
      foreach ($found in [regex]::Matches($line, '([^\s;]+) is not allowed here')) { $keys += $found.Groups[1].Value }
      if ($line -match '^\s+-\s+([^:]*):\s+Unrecognized keys?:\s+(.+)$') {
        $where = $Matches[1].Trim(); $names = @(($Matches[2] -split ',') | ForEach-Object { $_.Trim().Trim('"') })
        foreach ($name in $names) { $keys += $(if ($where -and $where -ne '(root)') { "$where.$name" } else { $name }) }
      }
    }
    return $keys
  }
  function Test-SettingsLoad($nodePath, $entryPath) {
    # The version reads the settings of THIS user folder (-UserDir), not whatever ~\.agent-sandbox is.
    $savedHome = $env:AGENT_SANDBOX_HOME
    $env:AGENT_SANDBOX_HOME = Get-UserFolder
    try { $out = (& $nodePath $entryPath config path 2>&1 | Out-String); $code = $LASTEXITCODE }
    finally { if ($null -eq $savedHome) { Remove-Item Env:\AGENT_SANDBOX_HOME -ErrorAction SilentlyContinue } else { $env:AGENT_SANDBOX_HOME = $savedHome } }
    return @{ ok = ($code -eq 0); text = $out }
  }
  function Remove-JsoncComments($text) {
    # // and /* */ comments out, strings untouched (config.json may have comments; ConvertFrom-Json refuses them).
    $builder = New-Object Text.StringBuilder
    $inString = $false; $i = 0
    while ($i -lt $text.Length) {
      $ch = $text[$i]
      if ($inString) {
        [void]$builder.Append($ch)
        if ($ch -eq '\' -and $i + 1 -lt $text.Length) { $i++; [void]$builder.Append($text[$i]) }
        elseif ($ch -eq '"') { $inString = $false }
      } elseif ($ch -eq '"') { $inString = $true; [void]$builder.Append($ch) }
      elseif ($ch -eq '/' -and $i + 1 -lt $text.Length -and $text[$i + 1] -eq '/') { while ($i -lt $text.Length -and $text[$i] -ne "`n") { $i++ }; continue }
      elseif ($ch -eq '/' -and $i + 1 -lt $text.Length -and $text[$i + 1] -eq '*') {
        $end = $text.IndexOf('*/', $i + 2)
        if ($end -lt 0) { break }
        $i = $end + 2; continue
      } else { [void]$builder.Append($ch) }
      $i++
    }
    return $builder.ToString()
  }
  function Write-SettingsWithout($fromFile, $toFile, $keys) {
    # config.json without these settings ("git.attribution"), every other setting (protections included) kept.
    $text = Remove-JsoncComments ([IO.File]::ReadAllText($fromFile))
    $object = $text | ConvertFrom-Json
    foreach ($key in $keys) {
      $path = @($key -split '\.')
      $holder = $object
      for ($n = 0; $n -lt $path.Count - 1 -and $holder; $n++) {
        $step = $holder.PSObject.Properties[$path[$n]]
        $holder = if ($step) { $step.Value } else { $null }
      }
      if ($holder -and $holder.PSObject.Properties[$path[-1]]) { $holder.PSObject.Properties.Remove($path[-1]) }
    }
    Write-TextAtomic $toFile (ConvertTo-Json -InputObject $object -Depth 32) (New-Object Text.UTF8Encoding($false))
  }
  function Resolve-Settings($target, $nodePath, $entryPath, $newSnapshot) {
    # After a switch to an older version: does it accept your settings? If not, offer the settings you had with it, or
    # put config.json aside while it runs. Nothing is deleted; updating again brings yours back.
    if (-not (Test-SettingsOwner)) { return }
    $probe = Test-SettingsLoad $nodePath $entryPath
    if ($probe.ok) { return }
    if ($probe.text -notmatch 'is not valid') { Warn "Version $target did not answer the settings check (see above); your settings were left as they are."; return }
    $keys = Get-RefusedKeys $probe.text
    $refusal = "$target will refuse your settings until you remove: $(if ($keys.Count) { $keys -join ', ' } else { 'what is listed above' })."
    Write-Host "   $target does not know a setting in config.json: $(if ($keys.Count) { $keys -join ', ' } else { 'see below' })." -ForegroundColor Yellow
    foreach ($line in ($probe.text -split "`r?`n")) { if ($line -match '^  - ') { Write-Host "   $line" } }
    $config = Join-Path (Get-UserFolder) 'config.json'
    $versionsBackups = Join-Path (Get-UserFolder) 'backups\versions'
    $own = $null
    if (Test-Path -LiteralPath $versionsBackups) {
      $own = @(Get-ChildItem -LiteralPath $versionsBackups -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like "$target-to-*" -and (Test-Path -LiteralPath (Join-Path $_.FullName 'config.json')) } | Sort-Object Name -Descending)[0]
    }
    $holdNow = Read-Hold
    $holder = if ($newSnapshot) { $newSnapshot } else { Join-Path $versionsBackups ('aside-' + (Get-Date).ToString('yyyyMMddHHmmss')) }
    $backup = $null
    $verified = $false
    if ($keys.Count -and (Test-Path -LiteralPath $config -PathType Leaf)) {
      # Only the settings it refuses come out; every other setting (networking, git, clipboard ...) stays.
      if (Ask-Yes "Take $($keys -join ', ') out of config.json while $target runs? Every other setting, your protections included, stays. Yours are kept whole (comments too) and come back when you update.") {
        New-Item -ItemType Directory -Force $holder | Out-Null
        $newer = Join-Path $holder 'config.newer.json'
        Copy-Item -LiteralPath $config -Destination $newer -Force
        $backup = @{ kind = 'strip'; newer = $newer }
        $removing = @($keys)
        for ($round = 0; $round -lt 5 -and -not $verified; $round++) {
          try { Write-SettingsWithout $newer $config $removing } catch { Warn "Could not take the settings out: $_"; break }
          $again = Test-SettingsLoad $nodePath $entryPath
          if ($again.ok) { $verified = $true; break }
          $more = @(Get-RefusedKeys $again.text | Where-Object { $removing -notcontains $_ })
          if ($again.text -notmatch 'is not valid' -or -not $more.Count) { break }
          $removing += $more
        }
        if (-not $verified) {
          Copy-Item -LiteralPath $newer -Destination $config -Force
          $backup = $null
          # Last resort, asked on its own: -Yes never answers it, because the defaults loosen every protection.
          if (Ask "Taking the settings out was not enough. Run $target on its built-in defaults instead? Networking, git access, clipboard and every other setting you made fall back to the defaults while it runs. Yours come back when you update.") {
            $defaultsAside = Join-Path $holder 'config.defaults-aside.json'
            Move-Item -LiteralPath $config -Destination $defaultsAside -Force
            $backup = @{ kind = 'defaults'; newer = $newer; moved = $defaultsAside }
          }
        }
      }
    } elseif ($own) {
      $when = $own.Name.Substring($own.Name.Length - 14)
      $shown = try { [datetime]::ParseExact($when, 'yyyyMMddHHmmss', $null).ToString('yyyy-MM-dd') } catch { $when }
      if (Ask-Yes "Use the settings you had with $target (saved $shown)? Yours are kept for when you update.") {
        $newer = Join-Path $own.FullName 'config.newer.json'
        Copy-Item -LiteralPath $config -Destination $newer -Force
        $backup = @{ kind = 'snapshot'; newer = $newer }
        Copy-Item -LiteralPath (Join-Path $own.FullName 'config.json') -Destination $config -Force
      }
    }
    if (-not $backup) { Warn $refusal; return }
    if (-not $verified) {
      $again = Test-SettingsLoad $nodePath $entryPath
      if (-not $again.ok) {
        if ($backup.kind -eq 'defaults') { Move-Item -LiteralPath $backup.moved -Destination $config -Force } else { Copy-Item -LiteralPath $backup.newer -Destination $config -Force }
        Warn $refusal
        return
      }
    }
    if ($holdNow) {
      # The first settings put aside are the ones that come back; a second step down keeps them.
      if (-not $holdNow.settingsAside) { $holdNow.settingsAside = $backup.newer }
      $holdNow.settingsPutHash = if (Test-Path -LiteralPath $config -PathType Leaf) { Get-FileSha $config } else { 'none' }
      Save-Hold $holdNow
    }
    $what = switch ($backup.kind) { 'strip' { "your settings without $($keys -join ', ')" } 'defaults' { 'the default settings' } default { 'the settings you had with it' } }
    Ok "$target runs with $what; yours are kept whole in $($backup.newer)"
  }
  function Get-RescueGeneration($file) {
    try { $text = [IO.File]::ReadAllText($file) } catch { return $null }
    if ($text -match '(?m)^# rescue-generation: (\d+)\s*$') { return [int]$Matches[1] }
    return $null
  }
  function Install-RescueCopy($packageFolder) {
    # <root>\rescue\install.ps1 (from the package just verified; only a same or newer generation replaces it) and the
    # <root>\bin\sandbox-rescue.cmd that runs it. Never fatal: the install already works.
    try {
      $rescueDir = Join-Path $toolFolder 'rescue'
      $source = Join-Path $packageFolder 'scripts\install.ps1'
      $copy = Join-Path $rescueDir 'install.ps1'
      if (Test-Path -LiteralPath $source -PathType Leaf) {
        $new = Get-RescueGeneration $source
        $have = if (Test-Path -LiteralPath $copy) { Get-RescueGeneration $copy } else { $null }
        if ($null -ne $new -and ($null -eq $have -or $new -ge $have)) {
          New-Item -ItemType Directory -Force $rescueDir | Out-Null
          if (Test-IsLink $rescueDir) { throw "refusing a link: $rescueDir" }
          Write-TextAtomic $copy ([IO.File]::ReadAllText($source)) (New-Object Text.ASCIIEncoding)
        }
      }
      if (Test-Path -LiteralPath $copy -PathType Leaf) {
        New-Item -ItemType Directory -Force $binFolder | Out-Null
        Write-AsciiAtomic (Join-Path $binFolder 'sandbox-rescue.cmd') (Get-RescueShimText)
      }
    } catch { Warn "Could not keep a rescue copy: $_" }
  }
  function Set-RecordAutoUpdate($on) {
    # install.json read and written back whole (other keys stay), with only autoUpdate changed.
    try {
      $file = Join-Path $toolFolder 'install.json'
      $recordObject = Read-JsonFile $file
      if (-not $recordObject) { return }
      $recordObject | Add-Member -NotePropertyName autoUpdate -NotePropertyValue ([bool]$on) -Force
      Write-JsonAtomic $file $recordObject
    } catch { Warn "Could not change automatic updates in install.json: $_" }
  }
  function Stop-StaleHold {
    # A hold the active version has outgrown (an older version updated itself, or its own installer ran) is over: the
    # settings put aside come back and automatic updates are as they were before it.
    $stale = Read-Hold
    $activeNow = Read-Pointer (Join-Path $toolFolder 'active-version') '^\d+\.\d+\.\d+$'
    if (-not $stale -or -not $activeNow -or $activeNow -eq $stale.version -or ([version]$activeNow) -lt ([version]$stale.version)) { return }
    try {
      Restore-AsideSettings $stale
      Remove-Item -LiteralPath (Get-HoldFile) -Force -ErrorAction Stop
      Set-RecordAutoUpdate $stale.autoUpdateBefore
      Write-Host "   The hold at $($stale.version) is over ($activeNow is active): your settings and automatic updates are back as they were." -ForegroundColor Yellow
    } catch { Warn "Could not end the hold at $($stale.version): $_" }
  }
  function Set-PreviousState($previousVersion) {
    # update-state.json "previous" is what --rollback returns to. Read and written back whole, so other keys stay.
    try {
      $file = Join-Path $toolFolder 'update-state.json'
      $stateObj = Read-JsonFile $file
      if (-not $stateObj) { $stateObj = [pscustomobject]@{} }
      $stateObj | Add-Member -NotePropertyName previous -NotePropertyValue $previousVersion -Force
      Write-JsonAtomic $file $stateObj
    } catch { Warn "Could not record the earlier version in update-state.json: $_" }
  }

  Write-Host 'windows-development-sandbox installer' -ForegroundColor White
  Write-Host 'Runs AI coding agents in Windows Sandbox, a throwaway Windows that is wiped when it closes.'

  # Where to install -----------------------------------------------------------------------------------------------
  $scopeName = $Scope
  # Run from <root>\rescue\install.ps1 (sandbox-rescue): that root is the install to work on.
  $scriptRoot = $null
  if ($isRescue -and -not $env:WDS_INSTALL_ROOT -and $PSScriptRoot -and (Split-Path -Leaf $PSScriptRoot) -eq 'rescue') {
    $candidate = Split-Path -Parent $PSScriptRoot
    if (Test-Path -LiteralPath (Join-Path $candidate 'install.json')) { $scriptRoot = $candidate }
  }
  if ($scriptRoot -and -not $scopeName) {
    $scopeName = if ($env:ProgramFiles -and $scriptRoot.StartsWith($env:ProgramFiles + '\', [StringComparison]::OrdinalIgnoreCase)) { 'AllUsers' } else { 'CurrentUser' }
  }
  if (-not $scopeName -and ($Uninstall -or $isRescue)) {
    # Remove or switch what is installed: the one install there is, or ask which when there are both.
    $userRoot = if ($env:WDS_INSTALL_ROOT) { $env:WDS_INSTALL_ROOT } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'WindowsDevelopmentSandbox' } else { $null }
    $hasUser = $userRoot -and (Test-Path -LiteralPath (Join-Path $userRoot 'active-version'))
    $hasMachine = $env:ProgramFiles -and (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'WindowsDevelopmentSandbox\active-version'))
    $verbPhrase = if ($Uninstall) { 'remove' } else { 'work on' }
    if ($hasUser -and $hasMachine) {
      if (-not $interactive) { Problem "There is an install for just you and one for everyone. Say which to $verbPhrase with -Scope CurrentUser or -Scope AllUsers."; return }
      Write-Host ''
      Write-Host "   $(if ($Uninstall) { 'Remove' } else { 'Work on' }):"
      Write-Host '     1) The install for just me'
      Write-Host '     2) The install for everyone on this PC (needs admin)'
      $choice = Read-Host '   Choose 1 or 2'
      if ($choice -match '^\s*1') { $scopeName = 'CurrentUser' } elseif ($choice -match '^\s*2') { $scopeName = 'AllUsers' } else { Write-Host '   Nothing changed.'; $script:WdsExit = 1; return }
    } elseif ($hasMachine) { $scopeName = 'AllUsers' }
    else { $scopeName = 'CurrentUser' }
  }
  if (-not $scopeName) {
    if ($interactive -and -not $Uninstall) {
      Write-Host ''
      Write-Host '   Install for:'
      Write-Host '     1) Just me'
      Write-Host '     2) Everyone on this PC (needs admin)'
      $choice = Read-Host '   Choose 1 or 2 [1]'
      $scopeName = if ($choice -match '^\s*2') { 'AllUsers' } else { 'CurrentUser' }
    } else { $scopeName = 'CurrentUser' }
  }
  $machine = $scopeName -eq 'AllUsers'
  if (-not $env:LOCALAPPDATA -or -not [IO.Path]::IsPathRooted($env:LOCALAPPDATA)) { Problem 'LOCALAPPDATA is not set, so there is nowhere safe to install.'; return }
  if ($machine) {
    if (-not $env:ProgramFiles -or -not [IO.Path]::IsPathRooted($env:ProgramFiles)) { Problem 'ProgramFiles is not set, so there is nowhere safe to install.'; return }
    $toolFolder = Join-Path $env:ProgramFiles 'WindowsDevelopmentSandbox'
  } elseif ($env:WDS_INSTALL_ROOT) {
    if (-not [IO.Path]::IsPathRooted($env:WDS_INSTALL_ROOT)) { Problem 'WDS_INSTALL_ROOT must be a full path.'; return }
    $toolFolder = [IO.Path]::GetFullPath($env:WDS_INSTALL_ROOT).TrimEnd('\')
  } elseif ($scriptRoot) {
    $toolFolder = [IO.Path]::GetFullPath($scriptRoot).TrimEnd('\')
  } else {
    # This tool's own folder, always under LOCALAPPDATA, never anything that could resolve to a profile or the current folder.
    $toolFolder = Join-Path $env:LOCALAPPDATA 'WindowsDevelopmentSandbox'
  }
  $binFolder = Join-Path $toolFolder 'bin'
  $machineData = Join-Path $(if ($env:ProgramData) { $env:ProgramData } else { 'C:\ProgramData' }) 'AgentSandbox'
  $shortcutFolder = [Environment]::GetFolderPath($(if ($machine) { 'CommonPrograms' } else { 'Programs' }))
  $shortcutFile = Join-Path $shortcutFolder 'Windows Development Sandbox.lnk'
  if ($machine -and -not $List -and -not $Settings -and -not (Test-Admin)) {
    if ($isRescue) { $script:WdsExit = 2 }
    Problem 'Installing for everyone needs admin rights.'
    Write-Host '   Run this in an admin PowerShell (right-click Start > Terminal (Admin)), or install for just you with -Scope CurrentUser.'
    return
  }

  # An install for just you cannot work next to one for everyone: the PC's PATH comes before yours, so every sandbox
  # command would still start the install for everyone (and an install that never runs says "OK" for nothing).
  if (-not $machine -and -not $Uninstall -and -not $env:WDS_INSTALL_ROOT -and $env:ProgramFiles -and (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'WindowsDevelopmentSandbox\active-version'))) {
    Problem 'There is already an install for everyone on this PC; an install for just you would never run (the PC''s PATH comes first).'
    Write-Host '   To use the install for everyone, nothing is needed: update it with sandbox update (admin) or install again with -Scope AllUsers.'
    Write-Host '   To switch to an install for just you, remove the one for everyone first, in an admin PowerShell:'
    Write-Host "     & ([scriptblock]::Create((irm https://github.com/$repo/releases/latest/download/install.ps1))) -Uninstall -Scope AllUsers"
    Write-Host '   then run this installer again with -Scope CurrentUser. Your saved data is kept.'
    return
  }

  # Uninstall ------------------------------------------------------------------------------------------------------
  if ($Uninstall) {
    Step "Removing windows-development-sandbox ($scopeName) from $toolFolder"
    $wasInstalled = Test-Path -LiteralPath $toolFolder
    Stop-ProgramProcesses $null
    $active = Read-Pointer (Join-Path $toolFolder 'active-version') '^\d+\.\d+\.\d+$'
    $taskScript = if ($active) { Join-Path $toolFolder "versions\$active\package\native\scripts\set-update-task.ps1" } else { $null }
    if ($machine -and $taskScript -and (Test-Path -LiteralPath $taskScript)) {
      & $powershellExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $taskScript -Remove | Out-Null
      if ($LASTEXITCODE -eq 0) { Ok 'automatic updates removed' } else { Warn "Could not remove the scheduled task \WindowsDevelopmentSandbox\Update (exit $LASTEXITCODE)." }
    }
    if ($machine) { Remove-StorageHelper $(if ($active) { Join-Path $toolFolder "versions\$active\package" } else { $null }) }
    Remove-PathEntry $binFolder $machine
    Ok 'taken off the PATH'
    Remove-AgentCommands
    if (Test-Path -LiteralPath $shortcutFile) { Remove-Item -LiteralPath $shortcutFile -Force -ErrorAction SilentlyContinue; Ok 'Start menu shortcut removed' }
    foreach ($name in 'bin', 'node', 'versions', 'staging', 'helper', 'rescue', 'active-version', 'active-node', 'install.json', 'update-state.json', 'hold.json', 'update.lock') {
      Remove-Inside (Join-Path $toolFolder $name) $toolFolder
    }
    if ((Test-Path -LiteralPath $toolFolder) -and -not (Get-ChildItem -LiteralPath $toolFolder -Force)) { Remove-Item -LiteralPath $toolFolder -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $toolFolder) { Warn "$toolFolder still has files in it (something may be using them); delete it when nothing runs." }
    elseif ($wasInstalled) { Ok 'program removed' }
    else { Write-Host '   Nothing was installed there.' }
    # Just you: the shared per-user folder is the default now; data an older version left in your profile still counts.
    $userData = Join-Path $env:LOCALAPPDATA 'AgentSandbox'
    if (-not $machine -and -not (Test-Path -LiteralPath $userData)) { $userData = Join-Path $machineData "users\$env:USERNAME" }
    $dataFolder = if ($machine) { $machineData } else { $userData }
    if (-not $RemoveData) {
      Write-Host "   Your saved data is kept in $dataFolder. To delete it too: install.ps1 -Uninstall -Scope $scopeName -RemoveData"
    } elseif (Test-Path -LiteralPath $dataFolder) {
      $approved = $ConfirmPreference -eq 'None'
      if (-not $approved -and $interactive) {
        if ($machine) { Write-Host "   This deletes the saved data of EVERY user of this PC (accounts, history, sandbox settings) in $dataFolder." }
        else { Write-Host "   This deletes your saved data (accounts, history, sandbox settings) in $dataFolder." }
        $approved = (Read-Host '   Type DELETE to continue') -ceq 'DELETE'
      }
      if (-not $approved) { Warn 'Saved data was not deleted (nothing typed, or no terminal; use -Confirm:$false in scripts).' }
      else {
        if (Test-SandboxRunning) { Warn 'A Windows Sandbox is running; close it first for everything to be deleted.' }
        Remove-Item -LiteralPath $dataFolder -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $dataFolder) { Warn "Some files in $dataFolder could not be deleted." } else { Ok "saved data removed ($dataFolder)" }
        if ($machine) {
          try { Remove-LocalGroup -Name $groupName -ErrorAction Stop; Ok "group $groupName removed" } catch { }
        }
      }
    } else { Ok 'there was no saved data' }
    return
  }

  # A hold the active version has outgrown ends here, before anything reads it.
  if (Test-SettingsOwner) { Complete-PendingRestores }
  if (-not $Settings) { Stop-StaleHold }

  # -Settings: your settings only, for the version that runs (no admin; for an all-users install, each user runs it).
  if ($Settings) {
    Step "Your settings, for the version that runs ($env:USERNAME)"
    $running = Read-Pointer (Join-Path $toolFolder 'active-version') '^\d+\.\d+\.\d+$'
    $runningNode = Read-Pointer (Join-Path $toolFolder 'active-node') '^v\d+\.\d+\.\d+$'
    if (-not $running -or -not $runningNode) { Problem "Nothing is installed in $toolFolder."; return }
    $settingsNode = Join-Path $toolFolder "node\$runningNode\node.exe"
    $settingsEntry = Join-Path $toolFolder "versions\$running\package\dist\bin\sandbox.js"
    $madeSnapshot = Save-SettingsSnapshot 'settings' $running
    $loads = Test-SettingsLoad $settingsNode $settingsEntry
    if ($loads.ok) { Ok "$running accepts your settings" }
    else { Resolve-Settings $running $settingsNode $settingsEntry $madeSnapshot }
    return
  }

  # Rescue: which version ------------------------------------------------------------------------------------------------
  $releases = @()
  $releasesFetched = $false
  if ($isRescue) {
    $rescueCurrent = Read-Pointer (Join-Path $toolFolder 'active-version') '^\d+\.\d+\.\d+$'
    $releases = @(Get-ReleaseList)
    $releasesFetched = $true
    $rows = @(Get-VersionRows $releases $rescueCurrent)
    $heldNow = Read-Hold
    if ($releases.Count -eq 0) { Write-Host '   GitHub could not be reached: only the installed versions are listed.' -ForegroundColor Yellow }
    if ($List -or $Pick -or (-not $Version -and -not $Rollback -and $interactive)) {
      Write-Host "sandbox-rescue ($(if ($machine) { 'everyone' } else { 'just you' }), $toolFolder)"
      Write-Host "Running $(if ($rescueCurrent) { $rescueCurrent } else { 'nothing' }). $(if ($heldNow) { 'Held at ' + $heldNow.version + ': automatic updates are off until you update.' } else { 'Not held.' })"
      Write-Host ''
      Write-VersionRows $rows 30
    }
    if ($List) { return }
    if ($Rollback) {
      $Version = Get-PreviousVersion $rescueCurrent
      if (-not $Version) { Problem 'There is no earlier version to go back to.'; return }
    } elseif ($Pick -or (-not $Version -and $interactive)) {
      if (-not $interactive -and -not $Yes) { Problem 'Say which version with -Version x.y.z, or -List.'; return }
      if (-not $rows.Count) { Problem 'No version to choose from.'; return }
      Write-Host ''
      $answer = Read-Host '   Install which? [1]'
      if (-not $answer) { $answer = '1' }
      if ($answer -match '^\d{1,3}$' -and [int]$answer -ge 1 -and [int]$answer -le $rows.Count) { $Version = $rows[[int]$answer - 1].Version }
      elseif ($answer -match '^\d+\.\d+\.\d+$') { $Version = $answer }
      else { Write-Host '   Nothing chosen.'; $script:WdsExit = 1; return }
    } elseif (-not $Version) {
      Write-Host '   Say which version with -Version x.y.z, or -List.'
      $script:WdsExit = 1
      return
    }
  }
  if ($Version) {
    if (([version]$Version) -lt ([version]$OldestInstallable)) { Problem "$Version is too old to install this way ($OldestInstallable or newer)."; return }
    $isHere = Test-Path -LiteralPath (Join-Path $toolFolder "versions\$Version\package\package.json")
    if (-not $isHere -and $releasesFetched -and $releases.Count -and -not (@($releases | Where-Object { $_.version -eq $Version }))) {
      Problem "$Version was never released."
      Write-Host '   Run it with -List to see the versions there are.'
      return
    }
  }

  # One update at a time: the program's own updater uses the same lock file.
  if (-not (Enter-UpdateLock)) { Problem 'An update is running right now. Try again in a minute.'; return }
  try {

  # 1. Windows edition -------------------------------------------------------------------------------------------
  if ($isRescue) { Write-Host '' } else {
  Step 'Checking your Windows edition'
  $cv = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
  $edition = [string]$cv.EditionID
  $build = [int]$cv.CurrentBuildNumber
  if ($edition -like 'Core*') {
    Problem "This PC runs Windows Home ($edition). Windows Sandbox is only part of Windows Pro, Enterprise and Education."
    Write-Host '   Upgrade to Windows Pro (Settings > System > Activation), then run this installer again.'
    return
  }
  if ($edition -like 'Server*') {
    Problem "This is Windows Server ($edition). Windows Sandbox needs Windows 10/11 Pro, Enterprise or Education."
    return
  }
  if ($build -lt 18305) {
    Problem "Windows build $build is too old. Windows Sandbox needs Windows 10 version 1903 or newer; run Windows Update."
    return
  }
  if ($edition -match '^(Professional|Enterprise|Education|IoTEnterprise)') { Ok "$($cv.ProductName -replace 'Windows 10', $(if ($build -ge 22000) { 'Windows 11' } else { 'Windows 10' })) ($edition, build $build)" }
  else { Warn "Not sure edition '$edition' has Windows Sandbox (it needs Pro, Enterprise or Education). Carrying on." }

  # 2. Hardware --------------------------------------------------------------------------------------------------
  Step 'Checking virtualization and memory'
  $cs = Get-CimInstance Win32_ComputerSystem
  $cpus = @(Get-CimInstance Win32_Processor)
  # With Hyper-V running, the CPU reports firmware virtualization as off, so a running hypervisor also counts.
  if ($cs.HypervisorPresent -or ($cpus | Where-Object { $_.VirtualizationFirmwareEnabled })) { Ok 'CPU virtualization is on' }
  else {
    Problem 'CPU virtualization looks switched off.'
    Write-Host '   Restart into your BIOS/UEFI settings and turn on Intel VT-x / AMD-V (sometimes called SVM), then try again.'
  }
  $ramGb = [math]::Round($cs.TotalPhysicalMemory / 1GB, 1)
  if ($ramGb -lt 4) { Problem "Only $ramGb GB of memory. Windows Sandbox needs at least 4 GB." }
  elseif ($ramGb -lt 8) { Warn "$ramGb GB of memory. It works, but 8 GB or more is recommended." }
  else { Ok "$ramGb GB of memory" }

  # 3. Windows Sandbox feature -----------------------------------------------------------------------------------
  Step 'Checking the Windows Sandbox feature'
  $exe = Join-Path $env:SystemRoot 'System32\WindowsSandbox.exe'
  # InstallState 1 = enabled. The query needs the Windows servicing service; when that is off, go by the program file.
  try { $state = (Get-CimInstance Win32_OptionalFeature -Filter "Name='$feature'" -ErrorAction Stop).InstallState } catch { $state = $null }
  if ($null -eq $state -and (Test-Path $exe)) { $state = 1 }
  if ($state -eq 1 -and (Test-Path $exe)) { Ok 'Windows Sandbox is enabled' }
  elseif ($state -eq 1) { Warn 'Windows Sandbox is enabled, but Windows needs a restart to finish.'; $rebootNeeded = $true }
  else {
    Write-Host '   Windows Sandbox is not turned on yet.'
    if (Ask 'Turn it on now? Windows will ask for admin permission') {
      Write-Host '   Enabling Windows Sandbox (this can take a minute)...'
      try {
        $p = Start-Process -FilePath $powershellExe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', "$enableCommand | Out-Null"
        if ($p.ExitCode -eq 0) { Ok 'Windows Sandbox enabled. Restart Windows to finish.'; $rebootNeeded = $true }
        else { Problem "Enabling Windows Sandbox failed (exit code $($p.ExitCode))." }
      } catch { Problem 'The admin prompt was declined, so Windows Sandbox was not enabled.' }
    } else {
      Problem 'Windows Sandbox is not enabled.'
      Write-Host '   To turn it on yourself, run this in an admin PowerShell, then restart Windows:'
      Write-Host "     $enableCommand" -ForegroundColor White
    }
  }
  }

  function Disable-AutoUpdate($reason) {
    # A failed install must not retry by itself: switch updates off in install.json and, for everyone, remove the scheduled
    # task (this window is an administrator then). Never throws: a task that stays still reads install.json and does nothing.
    try {
      $file = Join-Path $toolFolder 'install.json'
      if (Test-Path -LiteralPath $file) {
        $installSettings = Get-Content -LiteralPath $file -Raw -ErrorAction Stop | ConvertFrom-Json
        $installSettings | Add-Member -NotePropertyName autoUpdate -NotePropertyValue $false -Force
        Write-JsonAtomic $file $installSettings
      }
    } catch { Warn "Could not switch off automatic updates in install.json: $_" }
    if ($machine) {
      try {
        $current = Read-Pointer (Join-Path $toolFolder 'active-version') '^\d+\.\d+\.\d+$'
        $removeTaskScript = if ($current) { Join-Path $toolFolder "versions\$current\package\native\scripts\set-update-task.ps1" } else { $null }
        if ($removeTaskScript -and (Test-Path -LiteralPath $removeTaskScript)) { & $powershellExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $removeTaskScript -Remove | Out-Null }
      } catch { }
    }
    Write-Host "   Automatic updates are off ($reason). Turn them back on with: sandbox update --auto on" -ForegroundColor Yellow
  }

  # 4. What is installed now -------------------------------------------------------------------------------------
  Step 'Looking for an earlier install'
  $oldVersion = Read-Pointer (Join-Path $toolFolder 'active-version') '^\d+\.\d+\.\d+$'
  $oldNode = Read-Pointer (Join-Path $toolFolder 'active-node') '^v\d+\.\d+\.\d+$'
  if ($isRescue -and (-not $oldNode -or -not (Test-Path -LiteralPath (Join-Path $toolFolder "node\$oldNode\node.exe")))) {
    # A damaged pointer must not stop a rescue: any private Node that is here will do.
    $anyNode = @(Get-ChildItem -LiteralPath (Join-Path $toolFolder 'node') -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^v\d+\.\d+\.\d+$' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'node.exe')) } | Sort-Object { [version]$_.Name.TrimStart('v') })
    if ($anyNode.Count) { $oldNode = $anyNode[-1].Name }
  }
  $record = $null
  try { $record = Get-Content -LiteralPath (Join-Path $toolFolder 'install.json') -Raw -ErrorAction Stop | ConvertFrom-Json } catch { }
  # The commands of the version being replaced: its shims are put back if the new version fails.
  $oldBins = @{}
  if ($oldVersion) {
    try {
      $oldMeta = Get-Content -LiteralPath (Join-Path $toolFolder "versions\$oldVersion\package\package.json") -Raw -ErrorAction Stop | ConvertFrom-Json
      if ($oldMeta.bin) { foreach ($property in $oldMeta.bin.PSObject.Properties) { $oldBins[$property.Name] = [string]$property.Value } }
    } catch { }
    if (-not $oldBins.Count) { $oldBins['sandbox'] = 'dist/bin/sandbox.js' }
  }
  $packageFetched = $false
  $restoreFailed = $false
  function Restore-Previous($newBins, $shimsTouched, $pointersTouched) {
    # Puts the replaced version back: its pointers (when it is a different folder from the new one) and its shims, and
    # drops the commands only the new version had. Returns $true when the old version runs again.
    $ok = $true
    if (-not $oldVersion -or -not $oldNode) { return $false }
    if (($oldVersion -eq $newVersion -and -not $asideRestored -and -not $useInstalled) -or -not (Test-Path -LiteralPath (Join-Path $toolFolder "versions\$oldVersion\package\package.json"))) { return $false }
    try {
      if ($pointersTouched) {
        Write-Pointer (Join-Path $toolFolder 'active-node') $oldNode '^v\d+\.\d+\.\d+$'
        Write-Pointer (Join-Path $toolFolder 'active-version') $oldVersion '^\d+\.\d+\.\d+$'
      }
      if ($shimsTouched) {
        foreach ($command in $oldBins.Keys) {
          Write-AsciiAtomic (Join-Path $binFolder "$command.cmd") (Get-ShimText 'cmd' $command $oldBins[$command])
          Write-AsciiAtomic (Join-Path $binFolder $command) (Get-ShimText 'sh' $command $oldBins[$command])
        }
        foreach ($command in @($newBins.Keys)) {
          if (-not $oldBins.ContainsKey($command)) { Remove-Item -LiteralPath (Join-Path $binFolder "$command.cmd"), (Join-Path $binFolder $command) -Force -ErrorAction SilentlyContinue }
        }
      }
    } catch { Warn "Could not go back to version ${oldVersion}: $_"; $ok = $false }
    return $ok
  }
  # npm globals (the package under either name) and the 1.x private Node that ran them.
  $legacyNode = Join-Path $toolFolder 'node'
  $legacyNpms = New-Object System.Collections.Generic.List[string]
  $userNpm = Get-Command npm.cmd -ErrorAction SilentlyContinue
  # A rescue only switches versions: it looks for no older npm install.
  if ($userNpm -and -not $isRescue) { $legacyNpms.Add($userNpm.Source) }
  if (-not $isRescue -and (Test-Path -LiteralPath (Join-Path $legacyNode 'npm.cmd'))) { $legacyNpms.Add((Join-Path $legacyNode 'npm.cmd')) }
  $npmGlobals = New-Object System.Collections.Generic.List[object]
  foreach ($npm in ($legacyNpms | Select-Object -Unique)) {
    foreach ($pkg in 'windows-development-sandbox', 'agent-sandbox') {
      $listed = (& $npm ls -g --depth=0 $pkg 2>$null | Out-String)
      if ($listed -match "$([regex]::Escape($pkg))@") { $npmGlobals.Add(@{ npm = $npm; package = $pkg }) }
    }
  }
  $legacyWrappers = @()
  if ((Test-Path -LiteralPath $binFolder) -and -not $isRescue) {
    $legacyWrappers = @(Get-ChildItem -LiteralPath $binFolder -Filter '*.cmd' -File -ErrorAction SilentlyContinue | Where-Object {
      (Get-Content -LiteralPath $_.FullName -Raw -ErrorAction SilentlyContinue) -match '^@"[^"]+\.cmd" %\*\s*$'
    })
  }
  if ($oldVersion) { Ok "version $oldVersion is installed in $toolFolder; it is replaced by this one (and kept for a rollback)" }
  if ($npmGlobals.Count) { Write-Host "   Found the older npm install: $((@($npmGlobals | ForEach-Object { $_.package }) | Select-Object -Unique) -join ', '); it is removed once the new one works." }
  if ($legacyWrappers.Count) { Write-Host "   Found $($legacyWrappers.Count) command wrapper(s) of version 1.x in $binFolder; they are replaced." }
  if (-not $oldVersion -and -not $npmGlobals.Count -and -not $legacyWrappers.Count) { Ok 'nothing installed yet' }

  # 5. Private Node.js -------------------------------------------------------------------------------------------
  # Nothing is installed system-wide: a private Node (the official zip, checksum-verified) lives next to the tool and
  # runs only it. Only its commands go on the PATH, not node itself.
  Step 'Getting the private Node.js'
  $nodeVersion = $null
  if ($isRescue -and $oldNode -and (Test-Path -LiteralPath (Join-Path $toolFolder "node\$oldNode\node.exe"))) {
    # A rescue needs no network for this: the Node that is here runs the version.
    $nodeVersion = $oldNode
    Ok "Node.js $oldNode is already here"
  } else {
  try {
    New-Item -ItemType Directory -Force $toolFolder | Out-Null
    # A loop, not a pipeline: Windows PowerShell 5.1 passes a JSON array down the pipeline as ONE object.
    $lts = $null
    foreach ($release in (Invoke-RestMethod 'https://nodejs.org/dist/index.json' -UseBasicParsing)) { if ($release.lts) { $lts = $release.version; break } }
    if ($lts -notmatch '^v\d+\.\d+\.\d+$') { throw 'no Node.js LTS release found' }
    $nodeTarget = Join-Path $toolFolder "node\$lts"
    if (Test-Path -LiteralPath (Join-Path $nodeTarget 'node.exe')) { Ok "Node.js $lts is already here" }
    else {
      Write-Host "   Downloading Node.js $lts just for this tool (into $nodeTarget; nothing is installed system-wide) ..."
      $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
      $name = "node-$lts-win-$arch"
      # A fresh folder of our own for the download, so the only things deleted are folders made here.
      $work = Join-Path $toolFolder ('download-' + [guid]::NewGuid().ToString('N'))
      New-Item -ItemType Directory -Force $work | Out-Null
      try {
        $zip = Join-Path $work "$name.zip"
        Download-File "https://nodejs.org/dist/$lts/$name.zip" $zip
        $sums = (Invoke-WebRequest "https://nodejs.org/dist/$lts/SHASUMS256.txt" -UseBasicParsing).Content
        $expected = @($sums -split "`n" | Where-Object { $_ -match " $name\.zip\s*$" } | ForEach-Object { ($_ -split '\s+')[0] })
        if ($expected.Count -ne 1 -or -not (Test-Sha256 $zip $expected[0])) { throw "checksum mismatch for $name.zip" }
        $staging = Join-Path $work 'x'
        Expand-Archive -LiteralPath $zip -DestinationPath $staging -Force
        if (-not (Test-Path -LiteralPath (Join-Path $staging "$name\node.exe"))) { throw 'node.exe is not in the download' }
        New-Item -ItemType Directory -Force (Split-Path -Parent $nodeTarget) | Out-Null
        Move-Item -LiteralPath (Join-Path $staging $name) -Destination $nodeTarget
      } finally { Remove-Inside $work $toolFolder }
      Ok "Node.js $lts in $nodeTarget"
    }
    $nodeVersion = $lts
  } catch {
    if ($oldNode -and (Test-Path -LiteralPath (Join-Path $toolFolder "node\$oldNode\node.exe"))) {
      Warn "Could not download Node.js ($_); keeping $oldNode."
      $nodeVersion = $oldNode
    } else {
      Problem "Could not download Node.js: $_"
      Write-Host '   Check your internet connection and run this again.'
      return
    }
  }
  }
  $nodeExe = Join-Path $toolFolder "node\$nodeVersion\node.exe"

  # 6. The release package ---------------------------------------------------------------------------------------
  # Downloaded first and checked against the SHA-256 GitHub publishes for it. A package you named yourself with
  # WDS_PACKAGE is installed as given (and checked against WDS_SHA256 when you set it).
  Step 'Getting windows-development-sandbox'
  $download = Join-Path $toolFolder ('download-' + [guid]::NewGuid().ToString('N'))
  $tgz = $null
  # A version that is already installed and starts needs no download (a rescue works with no network). -Reinstall
  # downloads it again.
  $useInstalled = $false
  if ($Version -and -not $Reinstall -and -not $env:WDS_PACKAGE) {
    $installedMeta = Join-Path $toolFolder "versions\$Version\package\package.json"
    $installedEntry = Join-Path $toolFolder "versions\$Version\package\dist\bin\sandbox.js"
    if ((Test-Path -LiteralPath $installedMeta) -and (Test-Path -LiteralPath $nodeExe)) {
      $installedCheck = (& $nodeExe $installedEntry --version --short 2>&1 | Out-String).Trim()
      if ($LASTEXITCODE -eq 0 -and $installedCheck -eq $Version) { $useInstalled = $true; Ok "version $Version is installed and starts: nothing to download" }
      else { Warn "version $Version is installed but does not start ($installedCheck); it is downloaded again." }
    }
  }
  if (-not $useInstalled) {
  try {
    New-Item -ItemType Directory -Force $download | Out-Null
    if ($env:WDS_PACKAGE) {
      if ($env:WDS_PACKAGE -match '^https?://') {
        $tgz = Join-Path $download 'package.tgz'
        Download-File $env:WDS_PACKAGE $tgz
        $packageFetched = $true
      } elseif (Test-Path -LiteralPath $env:WDS_PACKAGE -PathType Leaf) { $tgz = (Resolve-Path -LiteralPath $env:WDS_PACKAGE).ProviderPath }
      else { throw "WDS_PACKAGE ($env:WDS_PACKAGE) is not a file or an https address" }
      if ($env:WDS_SHA256) {
        if (-not (Test-Sha256 $tgz $env:WDS_SHA256)) { throw 'the package does not match WDS_SHA256' }
        Ok 'package found and its SHA-256 matches WDS_SHA256'
      } else { Warn 'Installing the package named in WDS_PACKAGE as given (no WDS_SHA256 to check it against).' }
    } else {
      $releaseUrl = if ($Version) { "https://api.github.com/repos/$repo/releases/tags/v$Version" } else { "https://api.github.com/repos/$repo/releases/latest" }
      $release = Invoke-RestMethod $releaseUrl -UseBasicParsing -Headers @{ 'User-Agent' = 'windows-development-sandbox-installer' }
      $asset = @($release.assets | Where-Object { $_.name -match '^windows-development-sandbox-\d+\.\d+\.\d+\.tgz$' })[0]
      if (-not $asset) { throw 'the release has no windows-development-sandbox-x.y.z.tgz' }
      $expected = if ("$($asset.digest)" -match '^sha256:([0-9a-fA-F]{64})$') { $Matches[1] } else { $null }
      if (-not $expected) {
        # Without a digest in the API, the release's SHA256SUMS file lists it.
        $sumsAsset = @($release.assets | Where-Object { $_.name -eq 'SHA256SUMS' })[0]
        if ($sumsAsset) {
          $sumsText = (Invoke-WebRequest $sumsAsset.browser_download_url -UseBasicParsing).Content
          if ($sumsText -is [byte[]]) { $sumsText = [Text.Encoding]::UTF8.GetString($sumsText) }
          foreach ($line in ($sumsText -split "`n")) { if ($line.Trim() -match "^([0-9a-fA-F]{64})\s+\*?$([regex]::Escape($asset.name))$") { $expected = $Matches[1] } }
        }
      }
      $tgz = Join-Path $download $asset.name
      Download-File $asset.browser_download_url $tgz
      $packageFetched = $true
      if ($expected) {
        if (-not (Test-Sha256 $tgz $expected)) { throw 'the download does not match the SHA-256 GitHub lists for it' }
        Ok 'package downloaded and its SHA-256 matches'
      } elseif ($env:WDS_ALLOW_UNVERIFIED -eq '1') { Warn 'GitHub lists no SHA-256 for this package; installing it unverified because WDS_ALLOW_UNVERIFIED=1.' }
      else { throw 'GitHub lists no SHA-256 for this package, so it cannot be checked, and it is not installed. To install it anyway, set $env:WDS_ALLOW_UNVERIFIED = "1" and run the installer again.' }
    }
  } catch {
    Problem "Could not get the package: $_"
    Remove-Inside $download $toolFolder
    # Nothing was changed yet, so the earlier version still runs. A package that arrived but was refused (checksum) is a
    # failed install: automatic updates go off. No download at all (the network) is not: the next try may work.
    if ($oldVersion -and $packageFetched) {
      Write-Host "   Nothing was changed: you are still on version $oldVersion."
      Disable-AutoUpdate 'the package did not pass its checks'
    }
    return
  }
  }

  # 7. Put the version in place, then switch to it ------------------------------------------------------------------
  Step "Installing into $toolFolder"
  $newVersion = $null
  $createdVersion = $false
  $asideDir = $null
  $asideRestored = $false
  $activated = $false
  $shimsTouched = $false
  $bins = @{}
  $snapshot = $null
  $previousBefore = $null
  try {
    $stateBefore = Read-JsonFile (Join-Path $toolFolder 'update-state.json')
    if ($stateBefore -and "$($stateBefore.previous)" -match '^\d+\.\d+\.\d+$') { $previousBefore = "$($stateBefore.previous)" }
    if ($useInstalled) {
      $versionDir = Join-Path $toolFolder "versions\$Version"
      $meta = Get-Content -LiteralPath (Join-Path $versionDir 'package\package.json') -Raw | ConvertFrom-Json
      $newVersion = $Version
      if ($oldVersion -and $oldVersion -ne $newVersion) { $snapshot = Save-SettingsSnapshot $oldVersion $newVersion }
    } else {
    $stage = Join-Path $toolFolder ('staging\' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force $stage | Out-Null
    try {
      & $tarExe -xf $tgz -C $stage
      if ($LASTEXITCODE -ne 0) { throw "tar could not unpack the package (exit code $LASTEXITCODE)" }
      $packageJson = Join-Path $stage 'package\package.json'
      if (-not (Test-Path -LiteralPath $packageJson)) { throw 'the package has no package/package.json' }
      $meta = Get-Content -LiteralPath $packageJson -Raw | ConvertFrom-Json
      if ($meta.name -ne $packageName) { throw "the package is $($meta.name), not $packageName" }
      if ("$($meta.version)" -notmatch '^\d+\.\d+\.\d+$') { throw "the package has no x.y.z version ($($meta.version))" }
      $newVersion = "$($meta.version)"
      if ($oldVersion -and $oldVersion -ne $newVersion) { $snapshot = Save-SettingsSnapshot $oldVersion $newVersion }
      $versionDir = Join-Path $toolFolder "versions\$newVersion"
      if (Test-Path -LiteralPath $versionDir) {
        # A reinstall of the same version: the installed copy waits aside until the new one works, so a failure can put
        # it back. The name is not x.y.z, so nothing takes it for an installed version. Whatever still runs from it
        # (the web UI, a watcher) is stopped first.
        Stop-ProgramProcesses $null
        $asideDir = Join-Path $toolFolder ("versions\$newVersion.previous-" + [guid]::NewGuid().ToString('N'))
        try { Move-Item -LiteralPath $versionDir -Destination $asideDir -ErrorAction Stop }
        catch { $asideDir = $null; throw "version $newVersion is installed and in use; close the sandbox and every terminal running it, then try again" }
      }
      New-Item -ItemType Directory -Force (Join-Path $toolFolder 'versions') | Out-Null
      Move-Item -LiteralPath $stage -Destination $versionDir
      $createdVersion = $true
    } finally { Remove-Inside (Join-Path $toolFolder 'staging') $toolFolder }
    }
    $packageDir = Join-Path $versionDir 'package'
    $entry = Join-Path $packageDir 'dist\bin\sandbox.js'
    $started = (& $nodeExe $entry --version --short 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or $started -ne $newVersion) { throw "version $newVersion did not start: $started" }
    Ok "version $newVersion starts"
    if ($oldVersion -and ([version]$newVersion) -lt ([version]$oldVersion)) { Write-Host "   Going back to $newVersion from $oldVersion. Your saved data is not touched." -ForegroundColor Yellow }
    # Programs of the version being left that still run (the web UI above all) would keep launching its sandboxes.
    Stop-ProgramProcesses $newVersion

    # What this switch means for automatic updates. A switch to a version below the newest release is a hold: automatic
    # updates stay off (they would move straight back) until you update. Installing the newest ends the hold and puts
    # them back as they were. hold.json is a file older versions never open, so they cannot erase it. The hold is written
    # BEFORE the pointers move: if the power is lost half-way, the install is held, not one that an old version (which
    # honours install.json) updates straight back at the next check.
    $hold = Read-Hold
    $heldTarget = $false
    $endsHold = $false
    $newestRelease = $null
    if (-not $Version) { $newestRelease = $newVersion }
    else {
      if (-not $releasesFetched) { $releases = @(Get-ReleaseList); $releasesFetched = $true }
      if ($releases.Count) { $newestRelease = $releases[0].version }
    }
    if ($newestRelease) {
      $heldTarget = ([version]$newVersion) -lt ([version]$newestRelease)
      $endsHold = -not $heldTarget
    } elseif ($oldVersion) {
      # The newest release is not known (no network): going back is a hold; anything else leaves a hold as it is.
      $heldTarget = ([version]$newVersion) -lt ([version]$oldVersion)
    }
    $downgraded = [bool]($oldVersion -and ([version]$newVersion) -lt ([version]$oldVersion))
    # An older version moves under a running sandbox only when you insist: it may misread what the newer one wrote.
    if ($downgraded -and (Test-SandboxRunning) -and -not $Force) {
      throw "a sandbox is running, so $newVersion is not installed: an older version may not read what the running one wrote. Close the running sandbox first (its window), then try again. -Force goes on anyway."
    }
    $autoWasOn = [bool]($record -and $record.autoUpdate)
    $holdBefore = $hold
    $holdWrittenEarly = $false
    if ($heldTarget) {
      $before = if ($hold) { $hold.autoUpdateBefore } else { $autoWasOn }
      $held = @{ version = $newVersion; autoUpdateBefore = $before; at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); reason = $(if ($Rollback) { 'rollback' } else { 'downgrade' }); settingsAside = $(if ($hold) { $hold.settingsAside } else { $null }); settingsPutHash = $(if ($hold) { $hold.settingsPutHash } else { $null }) }
      Save-Hold $held
      $holdWrittenEarly = $true
      Set-RecordAutoUpdate $false
      if ($machine) {
        # The scheduled task would move the PC straight back to the newest release: removed by the target's own script.
        $taskScript = Join-Path $packageDir 'native\scripts\set-update-task.ps1'
        if (Test-Path -LiteralPath $taskScript) {
          & $powershellExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $taskScript -Remove | Out-Null
          if ($LASTEXITCODE -ne 0) { Warn "Could not remove the scheduled task \WindowsDevelopmentSandbox\Update (exit $LASTEXITCODE)." }
        }
      }
    }

    # The commands: one shim pair per bin entry of the package, then the pointers they read.
    $bins = @{}
    if ($meta.bin) { foreach ($property in $meta.bin.PSObject.Properties) { $bins[$property.Name] = [string]$property.Value } }
    if (-not $bins.ContainsKey('sandbox')) { throw 'the package has no sandbox command' }
    New-Item -ItemType Directory -Force $binFolder | Out-Null
    $shimsTouched = $true
    foreach ($command in $bins.Keys) {
      Write-AsciiAtomic (Join-Path $binFolder "$command.cmd") (Get-ShimText 'cmd' $command $bins[$command])
      Write-AsciiAtomic (Join-Path $binFolder $command) (Get-ShimText 'sh' $command $bins[$command])
    }
    foreach ($wrapper in $legacyWrappers) { if (-not $bins.ContainsKey([IO.Path]::GetFileNameWithoutExtension($wrapper.Name))) { Remove-Item -LiteralPath $wrapper.FullName -Force -ErrorAction SilentlyContinue } }
    # Commands earlier versions had and this one does not: their shims go, but only when the file is exactly ours.
    $removedCommands = @{ 'agent-sandbox' = 'agent-sandbox'; 'claude-sbx' = 'claude-sbx'; 'claude-sandbox' = 'claude-sbx'; 'codex-sbx' = 'codex-sbx'; 'codex-sandbox' = 'codex-sbx'; 'gemini-sbx' = 'gemini-sbx'; 'gemini-sandbox' = 'gemini-sbx'; 'claude-host' = 'claude-host'; 'sbx-show' = 'sbx-show'; 'sbx-hide' = 'sbx-hide' }
    foreach ($command in $removedCommands.Keys) {
      if ($bins.ContainsKey($command)) { continue }
      $staleTarget = 'dist/bin/' + $removedCommands[$command] + '.js'
      foreach ($pair in @(@("$command.cmd", 'cmd'), @($command, 'sh'))) {
        $staleFile = Join-Path $binFolder $pair[0]
        try { if ([IO.File]::ReadAllText($staleFile) -ceq (Get-ShimText $pair[1] $command $staleTarget)) { Remove-Item -LiteralPath $staleFile -Force -ErrorAction SilentlyContinue } } catch { }
      }
    }
    $activated = $true
    Write-Pointer (Join-Path $toolFolder 'active-node') $nodeVersion '^v\d+\.\d+\.\d+$'
    Write-Pointer (Join-Path $toolFolder 'active-version') $newVersion '^\d+\.\d+\.\d+$'
    $through = (& (Join-Path $binFolder 'sandbox.cmd') --version --short 2>&1 | Out-String).Trim()
    if ($through -ne $newVersion) { throw "the sandbox command did not run version $newVersion ($through)" }
    Ok "the sandbox command runs version $newVersion"
  } catch {
    Problem "Could not install: $_"
    # The hold written ahead of the switch goes with the switch (the earlier hold, if there was one, comes back).
    if ($holdWrittenEarly) { if ($holdBefore) { Save-Hold $holdBefore } else { Remove-Item -LiteralPath (Get-HoldFile) -Force -ErrorAction SilentlyContinue } }
    if ($asideDir -and (Test-Path -LiteralPath $asideDir)) {
      # The same version was being reinstalled: the copy that worked goes back in place.
      if ($createdVersion) { Remove-Inside $versionDir (Join-Path $toolFolder 'versions') }
      if (-not (Test-Path -LiteralPath $versionDir)) {
        try { Move-Item -LiteralPath $asideDir -Destination $versionDir -ErrorAction Stop; $asideRestored = $true } catch { Warn "Could not put the installed copy back from ${asideDir}: $_" }
      }
      $createdVersion = $false
    }
    if ($oldVersion) {
      # An upgrade or reinstall: put the earlier version back (pointers and commands) before anything else.
      $wentBack = Restore-Previous $bins $shimsTouched $activated
      if ($wentBack) { Write-Host "   The install was undone: you are on version $oldVersion again." -ForegroundColor Yellow }
      else { Warn "Could not put version $oldVersion back by itself. Run this installer again to repair the install." }
      Disable-AutoUpdate 'the install failed'
    }
    if ($createdVersion -and -not ($oldVersion -and $oldVersion -eq $newVersion)) { Remove-Inside (Join-Path $toolFolder "versions\$newVersion") (Join-Path $toolFolder 'versions') }
    Remove-Inside $download $toolFolder
    return
  }
  Remove-Inside $download $toolFolder
  # What --rollback goes back to: the version just left.
  if ($oldVersion -and $oldVersion -ne $newVersion) { Set-PreviousState $oldVersion }
  # Keep this version, the one it replaced and the one --rollback pointed at before this run; older ones go, and only
  # while no sandbox runs (helpers of this PC may still run an older version from its folder).
  if ((Test-Path -LiteralPath (Join-Path $toolFolder 'versions')) -and -not (Test-SandboxRunning)) {
    Get-ChildItem -LiteralPath (Join-Path $toolFolder 'versions') -Directory | Where-Object { $_.Name -match '^\d+\.\d+\.\d+$' -and $_.Name -ne $newVersion -and $_.Name -ne $oldVersion -and $_.Name -ne $previousBefore } | ForEach-Object { Remove-Inside $_.FullName (Join-Path $toolFolder 'versions') }
  }

  # PATH and Start menu (a rescue leaves both as they are: it only switches the version).
  if (-not $isRescue) {
    Add-PathEntry $binFolder $machine
    $env:Path = "$binFolder;$env:Path"
    Ok "$binFolder is on the PATH"
  }
  if ($isRescue) { }
  elseif ($StartMenuShortcut) {
    try { Set-Shortcut $shortcutFile (Join-Path $binFolder 'sandbox.cmd'); Ok 'Start menu shortcut (some antivirus tools flag it; see docs/install.md)' } catch { Warn "Could not make the Start menu shortcut: $_" }
  } else {
    # A shortcut that starts a command script looks like a malware loader to some antivirus tools (a false positive,
    # but an alarming one): none by default, and the one an earlier install made goes.
    foreach ($old in @($shortcutFile, (Join-Path ([Environment]::GetFolderPath('Programs')) 'Windows Development Sandbox.lnk'))) {
      if (Test-Path -LiteralPath $old) {
        Remove-Item -LiteralPath $old -Force -ErrorAction SilentlyContinue
        if (-not (Test-Path -LiteralPath $old)) { Ok "removed the Start menu shortcut $old (run sandbox in a terminal)" }
      }
    }
  }

  # 8. Everyone: the group, the machine folders and the machine settings --------------------------------------------
  $groupSid = $null
  if ($isRescue -and $record -and $record.groupSid) { $groupSid = [string]$record.groupSid }
  if ($machine -and -not $isRescue) {
    Step 'Setting up this PC for several users'
    try {
      if (-not (Get-LocalGroup -Name $groupName -ErrorAction SilentlyContinue)) { New-LocalGroup -Name $groupName -Description 'May use a shared Windows Development Sandbox' | Out-Null }
      $groupSid = (Get-LocalGroup -Name $groupName).SID.Value
      $members = @([Security.Principal.WindowsIdentity]::GetCurrent().Name) + $usersToAdd
      foreach ($member in ($members | Select-Object -Unique)) {
        try { Add-LocalGroupMember -Group $groupName -Member $member -ErrorAction Stop; Ok "$member is in the group $groupName" }
        catch { if ("$_" -match 'already a member') { Ok "$member is already in the group $groupName" } else { Warn "Could not add $member to $groupName ($_)." } }
      }

      # The machine tree. Each folder's permissions are written whole on every run, so a changed one is put right.
      $systemSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
      $adminsSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
      $ownerSid = New-Object Security.Principal.SecurityIdentifier('S-1-3-0')
      $groupId = New-Object Security.Principal.SecurityIdentifier($groupSid)
      function New-Rule($sid, $rights, $inherit, $propagation) {
        return New-Object Security.AccessControl.FileSystemAccessRule($sid, [Security.AccessControl.FileSystemRights]$rights, [Security.AccessControl.InheritanceFlags]$inherit, [Security.AccessControl.PropagationFlags]$propagation, [Security.AccessControl.AccessControlType]::Allow)
      }
      function Set-FolderAcl($path, $rules) {
        New-Item -ItemType Directory -Force $path | Out-Null
        $item = Get-Item -LiteralPath $path -Force
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "refusing a link: $path" }
        $acl = Get-Acl -LiteralPath $path
        $sddlBefore = $acl.GetSecurityDescriptorSddlForm('Access')
        $acl.SetAccessRuleProtection($true, $false)
        foreach ($existing in @($acl.Access)) { [void]$acl.RemoveAccessRuleSpecific($existing) }
        foreach ($rule in $rules) { $acl.AddAccessRule($rule) }
        # Set-Acl re-walks everything below (every user's storage: minutes), so only a folder that differs is written.
        if ($acl.GetSecurityDescriptorSddlForm('Access') -eq $sddlBefore) { return }
        Set-Acl -LiteralPath $path -AclObject $acl
      }
      $both = 'ContainerInherit, ObjectInherit'
      $adminRules = @((New-Rule $systemSid 'FullControl' $both 'None'), (New-Rule $adminsSid 'FullControl' $both 'None'))
      # Root: administrators change it, the group reads (config.json, migrations.json).
      Set-FolderAcl $machineData ($adminRules + (New-Rule $groupId 'ReadAndExecute' $both 'None'))
      # Its owner too (a per-user install may have made it): only administrators may change the folder that holds the
      # machine settings and the storage helper's log and record. Only this folder's owner changes; nothing is walked.
      & (Join-Path $env:SystemRoot 'System32\icacls.exe') $machineData /setowner '*S-1-5-32-544' /Q | Out-Null
      # users\: the group lists and creates folders here (this folder only); whoever creates a folder owns it alone.
      Set-FolderAcl (Join-Path $machineData 'users') ($adminRules + @((New-Rule $groupId 'ReadAndExecute, CreateDirectories' 'None' 'None'), (New-Rule $ownerSid 'FullControl' $both 'InheritOnly')))
      # active\: the group lists and creates files here, and reads every file; only the creator changes its own.
      Set-FolderAcl (Join-Path $machineData 'active') ($adminRules + @((New-Rule $groupId 'ReadAndExecute, CreateFiles' 'None' 'None'), (New-Rule $groupId 'Read' 'ObjectInherit' 'InheritOnly'), (New-Rule $ownerSid 'FullControl' 'ObjectInherit' 'InheritOnly')))
      Ok "$machineData and its permissions are in place"

      # The machine settings: where each user's data goes, and whether a sandbox is shared. Asked once; -Share / -NoShare
      # set it (also over an existing file). Not called $share: PowerShell names ignore case, and that is the -Share switch.
      $machineConfig = Join-Path $machineData 'config.json'
      $shareChoice = if ($Share) { $true } elseif ($NoShare) { $false } else { $null }
      if (Test-Path -LiteralPath $machineConfig) {
        if ($null -eq $shareChoice) { Ok "keeping the machine settings in $machineConfig" }
        else {
          $machineSettings = Get-Content -LiteralPath $machineConfig -Raw | ConvertFrom-Json
          if ($machineSettings.sharing) { $machineSettings.sharing | Add-Member -NotePropertyName otherUsers -NotePropertyValue $shareChoice -Force }
          else { $machineSettings | Add-Member -NotePropertyName sharing -NotePropertyValue ([pscustomobject]@{ otherUsers = $shareChoice }) -Force }
          Write-JsonAtomic $machineConfig $machineSettings
          Ok "sharing with other users: $(if ($shareChoice) { 'on' } else { 'off' })"
        }
      } else {
        if ($null -eq $shareChoice) { $shareChoice = Ask 'Let other users of this PC use a sandbox you start?' }
        $machineSettings = [ordered]@{ storage = [ordered]@{ root = '%ProgramData%\AgentSandbox\users\%USERNAME%' }; sharing = [ordered]@{ otherUsers = [bool]$shareChoice } }
        Write-JsonAtomic $machineConfig $machineSettings
        Ok "machine settings written to $machineConfig (sharing with other users: $(if ($shareChoice) { 'on' } else { 'off' }))"
      }
      Write-Host '   Users added to the group must sign out and in once.' -ForegroundColor Yellow
    } catch {
      Problem "Could not set up this PC for several users: $_"
      Write-Host '   The program is installed; fix the problem and run the installer again.'
    }
  }

  # 8b. Everyone: the storage helper, asked once ---------------------------------------------------------------------
  # A Windows service that mounts contained storage (a beta feature) without a permission prompt each time. It runs as
  # SYSTEM and answers only members of the group, for their own disk image in their own folder (docs/security.md).
  $helperOn = $false
  if ($isRescue) { $helperOn = [bool]($record -and $record.storageHelper) }
  elseif ($machine) {
    if ($ContainedStorageHelper) { $helperOn = $true }
    elseif ($NoContainedStorageHelper) { $helperOn = $false }
    elseif ($record -and $null -ne $record.storageHelper) { $helperOn = [bool]$record.storageHelper }
    else {
      Step 'Storage helper (for contained storage, beta)'
      Write-Host '   Contained storage keeps sandbox tools and logs in one disk image; mounting it needs administrator rights.'
      $helperOn = Ask 'Install a small Windows service so that it mounts without a Windows permission prompt each time?'
    }
    if ($helperOn -and -not $groupSid) {
      Warn 'The storage helper needs the group Agent Sandbox Users, which could not be set up; it was not installed.'
      $helperOn = $false
    } elseif ($helperOn) {
      Step 'Installing the storage helper'
      $helperScript = Join-Path $packageDir 'native\scripts\set-storage-helper.ps1'
      $output = & $powershellExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $helperScript -Install -GroupSid $groupSid -InstallRoot $toolFolder -Sources (Join-Path $packageDir 'native\csharp\StorageHelper') 2>&1 | Out-String
      if ($LASTEXITCODE -eq 0) { Ok 'the service AgentSandboxStorage runs; contained storage mounts without a permission prompt' }
      else {
        Problem "Could not install the storage helper (exit $LASTEXITCODE): $($output.Trim())"
        Write-Host '   Contained storage still works; it asks for permission each time.'
        $helperOn = $false
      }
    } else {
      Remove-StorageHelper $packageDir
    }
  }

  # 9. Automatic updates: asked once ----------------------------------------------------------------------------------
  # PowerShell names ignore case: this must not be called $autoUpdate, which IS the -AutoUpdate switch.
  $updatesOn = $false
  if ($AutoUpdate) { $updatesOn = $true }
  elseif ($NoAutoUpdate) { $updatesOn = $false }
  elseif ($record -and $null -ne $record.autoUpdate) { $updatesOn = [bool]$record.autoUpdate }
  elseif ($isRescue) { $updatesOn = $false }
  else {
    Step 'Automatic updates'
    $updatesOn = Ask 'Install new versions by itself when no sandbox is running?'
  }
  # The hold itself was written before the pointers moved (step 7). Here: a held target keeps automatic updates off, and
  # installing the newest ends a hold and puts them back as they were.
  if ($heldTarget) {
    if ($AutoUpdate) { Warn "-AutoUpdate is ignored: $newVersion is below the newest release, so automatic updates stay off until you update." }
    $updatesOn = $false
  } elseif ($endsHold -and $hold) {
    Restore-AsideSettings $hold
    Remove-Item -LiteralPath (Get-HoldFile) -Force -ErrorAction SilentlyContinue
    if (-not $AutoUpdate -and -not $NoAutoUpdate) { $updatesOn = $hold.autoUpdateBefore }
  }
  $installedAt = if ($record -and $record.installedAt) { [string]$record.installedAt } else { (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }
  Write-JsonAtomic (Join-Path $toolFolder 'install.json') ([ordered]@{ scope = $(if ($machine) { 'machine' } else { 'user' }); groupSid = $groupSid; autoUpdate = [bool]$updatesOn; storageHelper = [bool]$helperOn; installedAt = $installedAt })
  $cli = Join-Path $binFolder 'sandbox.cmd'
  if ($machine -and $heldTarget) {
    # The scheduled task was removed before the switch (step 7).
  } elseif ($machine -and ($updatesOn -or $NoAutoUpdate -or ($endsHold -and $hold))) {
    # The new version creates (or removes) the scheduled task itself.
    & $cli update --auto $(if ($updatesOn) { 'on' } else { 'off' })
    if ($LASTEXITCODE -ne 0) { Warn 'Could not set up automatic updates; run sandbox update --auto on in an admin terminal.' }
  }
  if ($updatesOn) { Ok 'automatic updates are on' }
  # An older version may refuse settings a newer one wrote (it rejects keys it does not know): found out now, not at the
  # next start.
  if ($downgraded) { Resolve-Settings $newVersion $nodeExe $entry $snapshot }
  # The rescue copy: the script that rolls back, even when no installed version runs.
  Install-RescueCopy $packageDir

  # 10. Remove what the new install replaces --------------------------------------------------------------------------
  if (-not $isRescue) {
  if ($npmGlobals.Count -or (Test-Path -LiteralPath (Join-Path $legacyNode 'node.exe'))) {
    Step 'Removing the older install'
    foreach ($global in $npmGlobals) {
      & $global.npm uninstall -g $global.package 2>&1 | Out-Null
      if ($LASTEXITCODE -eq 0) { Ok "removed the npm package $($global.package)" } else { Warn "Could not remove the npm package $($global.package); run: npm uninstall -g $($global.package)" }
    }
    # The 1.x private Node sat straight in node\; the new ones are in node\v22.x.y\.
    if (Test-Path -LiteralPath $legacyNode) {
      Get-ChildItem -LiteralPath $legacyNode -Force | Where-Object { $_.Name -notmatch '^v\d+\.\d+\.\d+$' } | ForEach-Object { Remove-Inside $_.FullName $legacyNode }
    }
  }
  # Older installs next to this one: the per-user install (never runs next to an all-users one) and the pre-rename
  # C:\Scripts\agent-sandbox layout. Each is offered for removal (default no); without a terminal only the command is shown.
  function Remove-OlderInstall($root, $label, $removeFolder) {
    Remove-PathEntry (Join-Path $root 'bin') $false
    if ($removeFolder) {
      if ((Get-Item -LiteralPath $root -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { Warn "$root is a link; left alone."; return }
      Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
    } else {
      foreach ($name in 'bin', 'node', 'versions', 'staging', 'rescue', 'active-version', 'active-node', 'install.json', 'update-state.json', 'hold.json', 'update.lock') {
        Remove-Inside (Join-Path $root $name) $root
      }
      if ((Test-Path -LiteralPath $root) -and -not (Get-ChildItem -LiteralPath $root -Force)) { Remove-Item -LiteralPath $root -Force -ErrorAction SilentlyContinue }
      $oldShortcut = Join-Path ([Environment]::GetFolderPath('Programs')) 'Windows Development Sandbox.lnk'
      if (Test-Path -LiteralPath $oldShortcut) { Remove-Item -LiteralPath $oldShortcut -Force -ErrorAction SilentlyContinue }
    }
    if (Test-Path -LiteralPath $root) { Warn "$root still has files in it (something may be using them); delete it when nothing runs." }
    else { Ok "removed $label ($root); your saved data was not touched" }
  }
  $userInstall = Join-Path $env:LOCALAPPDATA 'WindowsDevelopmentSandbox'
  if ($machine -and (Test-Path -LiteralPath (Join-Path $userInstall 'bin'))) {
    Warn "An install for just you is in $userInstall. It never runs: the install for everyone comes first on the PATH."
    if (-not (Ask 'Remove the install for just you now? Your saved data is kept.')) {
      Write-Host "   Remove it later with: install.ps1 -Uninstall -Scope CurrentUser" -ForegroundColor Yellow
    } else { Remove-OlderInstall $userInstall 'the install for just you' $false }
  }
  $scriptsInstall = 'C:\Scripts\agent-sandbox'
  if (Test-Path -LiteralPath (Join-Path $scriptsInstall 'bin')) {
    Warn "An older layout of this tool is in $scriptsInstall (its bin folder is on your PATH); it is not used any more."
    if (-not (Ask "Delete $scriptsInstall and take it off the PATH?")) {
      Write-Host "   Remove it later with: Remove-Item -Recurse -Force '$scriptsInstall' (and take $scriptsInstall\bin off your PATH)" -ForegroundColor Yellow
    } else { Remove-OlderInstall $scriptsInstall 'the older layout' $true }
  }
  if ($machine -and (Test-Path -LiteralPath (Join-Path $env:LOCALAPPDATA 'AgentSandbox'))) {
    # Measured, not moved: this window is an administrator, so files moved from here would end up owned by Administrators.
    $oldData = Join-Path $env:LOCALAPPDATA 'AgentSandbox'
    $dataBytes = [long]((Get-ChildItem -LiteralPath $oldData -Recurse -File -Force -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum)
    $dataSize = if ($dataBytes -ge 1GB) { '{0:N1} GB' -f ($dataBytes / 1GB) } elseif ($dataBytes -ge 1MB) { '{0:N0} MB' -f ($dataBytes / 1MB) } else { '{0:N0} KB' -f [math]::Ceiling($dataBytes / 1KB) }
    Write-Host "   Your earlier saved data is in $oldData ($dataSize). The first time you run sandbox (in a normal terminal) it offers to move it to $machineData\users\<your name> - nothing is moved without asking." -ForegroundColor Cyan
  }

  }

  # 11. Settings and check ---------------------------------------------------------------------------------------------
  # A rescue only switches: no migrate (an older version may not have it) and no doctor (what it checks may be what is
  # broken). Going back runs no migration: your settings came from the snapshot and the probe above.
  if ($isRescue) {
    # Nothing more to do here.
  } elseif ($machine) {
    # This window runs as administrator: folders it made would belong to Administrators, not to you.
    Write-Host ''
    Write-Host 'Open a normal terminal and run sandbox doctor: the first run sets up your saved settings.'
  } elseif ($downgraded) {
    Step 'Checking everything with sandbox doctor'
    & $cli doctor
  } else {
    Step 'Bringing your saved settings up to date'
    & $cli migrate
    if ($LASTEXITCODE -ne 0 -and $oldVersion -and $oldVersion -ne $newVersion) {
      # The new version cannot read your settings: undo the upgrade (your saved data is untouched).
      Problem "Version $newVersion could not bring your saved settings up to date (exit code $LASTEXITCODE)."
      if (Restore-Previous $bins $true $true) {
        Write-Host "   The install was undone: you are on version $oldVersion again." -ForegroundColor Yellow
        Remove-Inside (Join-Path $toolFolder "versions\$newVersion") (Join-Path $toolFolder 'versions')
      } else { Warn "Could not put version $oldVersion back by itself. Run this installer again to repair the install." }
      if ($endsHold -and $hold) { Save-Hold $hold }
      Disable-AutoUpdate 'the install failed'
      return
    }
    Step 'Checking everything with sandbox doctor'
    & $cli doctor
  }

  # The new copy of a reinstalled version works: the old one kept aside can go.
  if ($asideDir -and (Test-Path -LiteralPath $asideDir)) { Remove-Inside $asideDir (Join-Path $toolFolder 'versions') }

  # Summary ------------------------------------------------------------------------------------------------------
  Write-Host ''
  if ($isRescue) {
    Write-Host "Now on $newVersion.$(if ($heldTarget) { ' Automatic updates are off until you update.' } elseif ($updatesOn) { ' Automatic updates are on.' })" -ForegroundColor Green
    if ($problems.Count) { foreach ($item in $problems) { Write-Host "  - $item" } }
    return
  }
  if ($heldTarget) { Write-Host "Now on $newVersion. Automatic updates are off until you update." -ForegroundColor Yellow }
  if ($problems.Count) {
    Write-Host 'Installed, but some things need fixing before a sandbox can start:' -ForegroundColor Yellow
    foreach ($item in $problems) { Write-Host "  - $item" }
  }
  if ($rebootNeeded) { Write-Host 'Restart Windows to finish turning on Windows Sandbox.' -ForegroundColor Yellow }
  Write-Host ''
  Write-Host 'What next:' -ForegroundColor Cyan
  Write-Host '  1. Open a new terminal and cd into a project folder.'
  Write-Host '  2. Run sandbox for the menu, sandbox claude for Claude Code, or sandbox start for a sandbox with no agent.'
  Write-Host '  3. Run sandbox setup or sandbox doctor any time to check this PC again; sandbox update to get a newer version.'
  } finally { Exit-UpdateLock }
}
# A rescue run as a file ends with its exit code (0 done, 1 failed, 2 needs admin). Run as a script block (the
# one-liner) it never closes your window.
if ($script:WdsRescue -and $PSCommandPath -and $script:WdsExit) { exit $script:WdsExit }
