# End-to-end run of the Windows one-line installer and the `usertasks` command on a
# Windows machine with Docker Desktop (Linux containers, WSL 2). The PowerShell twin of
# scripts/install-e2e.sh; it drives the real installer against published releases (or
# your own, with -ReleaseBase and -ReleaseKeyFile). Docs: deploy/install/README.md.
#
#   powershell -ExecutionPolicy Bypass -File deploy\install\test\win-e2e.ps1 `
#     -FromVersion 0.4.6 -ToVersion 0.4.7 -Report C:\e2e\report.md
#
# Steps (run in this order; -Only picks some, e.g. -Only install,commands,purge):
#   install    fresh install, everything in containers ("standalone"), -Dir with a space,
#              -Port, non-interactive; health, setup code printed, PATH
#   rerun      the installer again: idempotent, .env unchanged
#   commands   status, logs, stop, start, restart, setup-code, version, help (bin\usertasks.cmd
#              in a fresh PowerShell process), and a stale lock cleared
#   backup     backup -> marker table created -> restore latest -> marker gone
#   upgrade    forced failures with test images built from the installed one (a failing
#              migration: nothing switched; a server that exits: rolled back to -FromVersion),
#              then the upgrade to -ToVersion (-UpgradeVia wrapper|installer), no-op re-run,
#              downgrade refused
#   config     usertasks config -Preset standalone
#   uninstall  data kept: containers gone, volumes and folder kept, PATH entry removed
#   reinstall  the installer finds the kept data
#   purge      uninstall -Purge: volumes and the folder gone, no "batch file cannot be found"
#
# Works in Windows PowerShell 5.1 and PowerShell 7. Prints a PASS/FAIL table with timings
# and writes it, with the machine details, as markdown to -Report. Exit code 1 on a failure.

param(
  [string]$FromVersion = '',
  [string]$ToVersion = '',
  [string]$Dir = '',
  [int]$Port = 3491,
  [ValidateSet('powershell', 'pwsh')][string]$Shell = 'powershell',
  [string[]]$Only = @(),
  [string]$Report = '',
  [string]$Project = 'ut-win-e2e',
  [string]$Installer = '',
  [string]$ReleaseBase = '',
  [string]$ReleaseKeyFile = '',
  [ValidateSet('wrapper', 'installer')][string]$UpgradeVia = 'wrapper',
  [switch]$Keep
)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$AllSteps = @('install', 'rerun', 'commands', 'backup', 'upgrade', 'config', 'uninstall', 'reinstall', 'purge')
$Steps = $AllSteps
if ($Only.Count -gt 0) {
  # -Only a,b as one string or several
  $want = @(); foreach ($o in $Only) { $want += ($o -split ',') | ForEach-Object { $_.Trim() } | Where-Object { $_ } }
  foreach ($w in $want) { if ($AllSteps -notcontains $w) { Write-Host "unknown step: $w (steps: $($AllSteps -join ', '))" -ForegroundColor Red; exit 2 } }
  $Steps = @($AllSteps | Where-Object { $want -contains $_ })
}

$Stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
$Work = Join-Path ([IO.Path]::GetTempPath()) "ut-win-e2e-$Stamp"
New-Item -ItemType Directory -Force -Path $Work | Out-Null
if (-not $Dir) { $Dir = Join-Path ([IO.Path]::GetTempPath()) 'ut e2e\install' }
$Dir = [IO.Path]::GetFullPath($Dir)
if (-not $Report) { $Report = Join-Path $Work 'report.md' }
$Log = Join-Path $Work 'e2e.log'
$Bin = Join-Path $Dir 'bin'
$UtCmd = Join-Path $Bin 'usertasks.cmd'
[IO.File]::WriteAllText($Log, '')

if ($Shell -eq 'pwsh') {
  $c = Get-Command pwsh -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $c) { Write-Host 'pwsh (PowerShell 7) is not on PATH' -ForegroundColor Red; exit 2 }
  $ShellExe = $c.Source
} else {
  $ShellExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  if (-not (Test-Path $ShellExe)) { $ShellExe = 'powershell.exe' }
}

if (-not $Installer) { $Installer = Join-Path $PSScriptRoot '..\install.ps1' }
if ($Installer -match '^https?://') {
  $dl = Join-Path $Work 'install.ps1'
  Invoke-WebRequest -UseBasicParsing $Installer -OutFile $dl
  $Installer = $dl
}
$Installer = (Resolve-Path $Installer).Path

# The environment every child process gets (no questions, no browser, ports beside -Port).
$env:USERTASKS_NONINTERACTIVE = '1'
$env:USERTASKS_NO_BROWSER = '1'
$env:USERTASKS_MAILPIT_PORT = "$($Port + 1)"
$env:USERTASKS_MINIO_CONSOLE_PORT = "$($Port + 2)"
Remove-Item Env:USERTASKS_DIR -ErrorAction SilentlyContinue
Remove-Item Env:USERTASKS_UPGRADE_HANDOFF -ErrorAction SilentlyContinue
if ($ReleaseBase) { $env:USERTASKS_RELEASE_BASE = $ReleaseBase }
if ($ReleaseKeyFile) { $env:USERTASKS_RELEASE_KEY_FILE = (Resolve-Path $ReleaseKeyFile).Path }

# -- results ------------------------------------------------------------------

$Results = New-Object System.Collections.ArrayList
$script:CurrentStep = ''
function Add-Result([string]$check, [string]$result, [double]$seconds, [string]$note) {
  [void]$Results.Add([pscustomobject]@{ Step = $script:CurrentStep; Check = $check; Result = $result; Seconds = [math]::Round($seconds, 1); Note = $note })
  $color = 'Green'; if ($result -eq 'FAIL') { $color = 'Red' } elseif ($result -eq 'SKIP') { $color = 'Yellow' }
  $n = ''; if ($note) { $n = "  ($note)" }
  Write-Host ('{0,-5} {1,-10} {2}{3}  [{4:N1}s]' -f $result, $script:CurrentStep, $check, $n, $seconds) -ForegroundColor $color
  Add-Content -LiteralPath $Log -Value "== $result $($script:CurrentStep): $check $n"
}
# Check <description> { <script returning $true on success> }
function Check([string]$check, [scriptblock]$test) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $ok = $false; $note = ''
  # The last value the check returns decides (anything a command printed before it does not).
  try { $res = @(& $test); $ok = ($res.Count -gt 0) -and [bool]$res[-1] } catch { $ok = $false; $note = $_.Exception.Message }
  $sw.Stop()
  $r = 'FAIL'; if ($ok) { $r = 'PASS' }
  Add-Result $check $r $sw.Elapsed.TotalSeconds $note
  return $ok
}
function Skip([string]$check, [string]$why) { Add-Result $check 'SKIP' 0 $why }

# -- helpers ------------------------------------------------------------------

function Quote([string]$s) { return "'" + $s.Replace("'", "''") + "'" }
# Invoke-Fresh <code>: run PowerShell code in a new $ShellExe process; @{ Code; Out }.
function Invoke-Fresh([string]$code) {
  $full = "`$ProgressPreference = 'SilentlyContinue'`n$code"
  $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($full))
  Add-Content -LiteralPath $Log -Value "`$ $code"
  $out = & $ShellExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $enc 2>&1
  $rc = $LASTEXITCODE
  $text = (@($out) | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { $_.Exception.Message } else { "$_" } }) -join "`n"
  Add-Content -LiteralPath $Log -Value $text
  Add-Content -LiteralPath $Log -Value "(exit code $rc)"
  return @{ Code = $rc; Out = $text }
}
# Invoke-Ut <args>: bin\usertasks.cmd <args> in a fresh PowerShell (as a person would type it).
function Invoke-Ut([string[]]$utArgs) {
  $a = ($utArgs | ForEach-Object { Quote $_ }) -join ' '
  return (Invoke-Fresh "& $(Quote $UtCmd) $a; exit `$LASTEXITCODE")
}
# Invoke-Installer [version] [extra args]: the one-line installer for -Dir/-Port/-Project.
function Invoke-Installer([string]$version, [string[]]$extra = @()) {
  $a = @('-Dir', $Dir, '-Port', "$Port", '-Project', $Project, '-Preset', 'standalone')
  if ($version) { $a += @('-Version', $version) }
  # Parameter names stay bare: a quoted '-Dir' is a positional string to PowerShell, not a parameter.
  $line = ($a | ForEach-Object { if ($_ -like '-*') { $_ } else { Quote $_ } }) -join ' '
  $more = ($extra | ForEach-Object { if ($_ -like '-*') { $_ } else { Quote $_ } }) -join ' '
  return (Invoke-Fresh "& $(Quote $Installer) $line -NonInteractive -NoBrowser $more; if (`$?) { exit 0 } else { exit 1 }")
}
function Get-StateValue([string]$key) {
  $f = Join-Path $Dir 'state.env'
  if (-not (Test-Path -LiteralPath $f)) { return '' }
  $v = ''
  foreach ($l in [IO.File]::ReadAllLines($f)) { if ($l.StartsWith("$key=")) { $v = $l.Substring($key.Length + 1) } }
  return $v
}
function Test-Healthy([int]$wait = 0) {
  $deadline = (Get-Date).AddSeconds($wait)
  do {
    try { $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 5 "http://127.0.0.1:$Port/api/config/public"; if ($r.StatusCode -ge 200 -and $r.StatusCode -lt 300) { return $true } } catch { }
    if ((Get-Date) -lt $deadline) { Start-Sleep -Seconds 3 }
  } while ((Get-Date) -lt $deadline)
  return $false
}
function Get-ServiceContainer([string]$service) {
  return (& docker ps -q --filter "label=com.docker.compose.project=$Project" --filter "label=com.docker.compose.service=$service" 2>$null | Select-Object -First 1)
}
function Invoke-Sql([string]$sql) {
  $c = Get-ServiceContainer 'postgres'
  if (-not $c) { return '' }
  $out = & docker exec $c psql -U usertasks -d usertasks -tAc $sql 2>&1
  Add-Content -LiteralPath $Log -Value "sql> $sql`n$(@($out) -join "`n")"
  return ((@($out) | ForEach-Object { "$_" }) -join "`n").Trim()
}
function Test-Volume([string]$name) { & docker volume inspect $name *> $null; return ($LASTEXITCODE -eq 0) }
function Get-UserPath { $p = [Environment]::GetEnvironmentVariable('Path', 'User'); if (-not $p) { $p = '' }; return @($p -split ';') }
function Get-EnvHash { $f = Join-Path $Dir '.env'; if (Test-Path -LiteralPath $f) { return (Get-FileHash -LiteralPath $f).Hash }; return '' }
function Test-WrapperHas([string]$text) {
  $f = Join-Path $Bin 'usertasks.ps1'
  return ((Test-Path -LiteralPath $f) -and (Select-String -Quiet -SimpleMatch -Pattern $text -LiteralPath $f))
}
function Get-InstallVersion { $v = $FromVersion; if (-not $v) { $v = $ToVersion }; return $v }

# -- steps --------------------------------------------------------------------

function Step-Install {
  if (Test-Path -LiteralPath (Join-Path $Dir 'state.env')) {
    Write-Host "An install is in $Dir already: removing it first (uninstall -Purge)" -ForegroundColor Yellow
    Invoke-Ut @('uninstall', '-Purge', '-Yes') | Out-Null
    $deadline = (Get-Date).AddSeconds(90); while ((Test-Path -LiteralPath $Dir) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
  }
  $script:InstallOut = ''
  Check "install.ps1 $(Get-InstallVersion) into '$Dir' on port $Port (standalone, non-interactive)" { $r = Invoke-Installer (Get-InstallVersion); $script:InstallOut = $r.Out; $r.Code -eq 0 } | Out-Null
  Check "healthy on port $Port" { Test-Healthy 60 } | Out-Null
  $v = Get-InstallVersion
  if ($v) { Check "state.env records $v" { (Get-StateValue 'USERTASKS_VERSION') -eq $v } | Out-Null }
  Check 'state.env records the standalone preset and project' { ((Get-StateValue 'USERTASKS_PRESET') -eq 'standalone') -and ((Get-StateValue 'USERTASKS_PROJECT') -eq $Project) } | Out-Null
  Check 'the installer printed the setup code from .env' {
    $code = ''; foreach ($l in [IO.File]::ReadAllLines((Join-Path $Dir '.env'))) { if ($l -like 'USERTASKS_SETUP_CODE=*') { $code = $l.Substring(21) } }
    $code -and $script:InstallOut.Contains($code)
  } | Out-Null
  Check 'bin\usertasks.cmd and usertasks-server.cmd written' { (Test-Path -LiteralPath $UtCmd) -and (Test-Path -LiteralPath (Join-Path $Bin 'usertasks-server.cmd')) } | Out-Null
  Check 'bin is on the user PATH' { (Get-UserPath) -contains $Bin } | Out-Null
}

function Step-Rerun {
  $before = Get-EnvHash
  Check 'the installer again (idempotent)' { (Invoke-Installer (Get-StateValue 'USERTASKS_VERSION')).Code -eq 0 } | Out-Null
  Check '.env unchanged by the re-run' { $before -and ((Get-EnvHash) -eq $before) } | Out-Null
  Check 'healthy after the re-run' { Test-Healthy 60 } | Out-Null
}

function Step-Commands {
  Check 'usertasks status' { $r = Invoke-Ut @('status'); ($r.Code -eq 0) -and ($r.Out -match 'healthy') } | Out-Null
  Check 'usertasks logs --tail 20 app' { $r = Invoke-Ut @('logs', '--tail', '20', 'app'); $r.Code -eq 0 } | Out-Null
  Check 'usertasks stop (app stops answering)' { $r = Invoke-Ut @('stop'); ($r.Code -eq 0) -and -not (Test-Healthy 0) } | Out-Null
  Check 'usertasks start (healthy again)' { $r = Invoke-Ut @('start'); ($r.Code -eq 0) -and (Test-Healthy 30) } | Out-Null
  Check 'usertasks restart' { $r = Invoke-Ut @('restart'); ($r.Code -eq 0) -and (Test-Healthy 60) } | Out-Null
  Check 'usertasks setup-code' { (Invoke-Ut @('setup-code')).Code -eq 0 } | Out-Null
  Check 'usertasks version' { $r = Invoke-Ut @('version'); ($r.Code -eq 0) -and ($r.Out -match ('UserTasks ' + [regex]::Escape((Get-StateValue 'USERTASKS_VERSION')))) } | Out-Null
  Check 'usertasks help' { $r = Invoke-Ut @('help'); ($r.Code -eq 0) -and ($r.Out -match 'usertasks upgrade') } | Out-Null
  Check 'usertasks-server.cmd works too' { (Invoke-Fresh "& $(Quote (Join-Path $Bin 'usertasks-server.cmd')) version; exit `$LASTEXITCODE").Code -eq 0 } | Out-Null
  if (Test-WrapperHas 'Get-StaleLockReason') {
    Check 'a stale lock (its process gone) is cleared with a warning' {
      $p = Start-Process -FilePath $ShellExe -ArgumentList '-NoProfile', '-Command', 'exit 0' -PassThru -WindowStyle Hidden
      $p.WaitForExit()
      $l = Join-Path $Dir '.lock'; New-Item -ItemType Directory -Force -Path $l | Out-Null
      [IO.File]::WriteAllText((Join-Path $l 'owner'), "pid=$($p.Id)`nstarted=$((Get-Date).ToUniversalTime().AddMinutes(-5).ToString('o'))`ntoken=e2e`n")
      $r = Invoke-Ut @('backup', '-Out', (Join-Path $Work 'backup-stale-lock'))
      ($r.Code -eq 0) -and ($r.Out -match 'stale lock') -and -not (Test-Path -LiteralPath $l)
    } | Out-Null
    Check 'a live lock is refused with its process named' {
      $l = Join-Path $Dir '.lock'; New-Item -ItemType Directory -Force -Path $l | Out-Null
      [IO.File]::WriteAllText((Join-Path $l 'owner'), "pid=$PID`nstarted=$((Get-Date).ToUniversalTime().ToString('o'))`ntoken=e2e`n")
      $r = Invoke-Ut @('backup', '-Out', (Join-Path $Work 'backup-live-lock'))
      Remove-Item -Recurse -Force -LiteralPath $l
      ($r.Code -ne 0) -and ($r.Out -match "process $PID")
    } | Out-Null
  } else { Skip 'stale lock cleared' 'the installed wrapper predates stale-lock detection' }
}

function Step-Backup {
  $before = @(Get-ChildItem -Directory -LiteralPath (Join-Path $Dir 'backups') -ErrorAction SilentlyContinue).Count
  Check 'usertasks backup' { (Invoke-Ut @('backup')).Code -eq 0 } | Out-Null
  $latest = Get-ChildItem -Directory -LiteralPath (Join-Path $Dir 'backups') -ErrorAction SilentlyContinue | Sort-Object Name | Select-Object -Last 1
  Check 'backup has database.dump, files.tar.gz and env' {
    $latest -and (@(Get-ChildItem -Directory -LiteralPath (Join-Path $Dir 'backups')).Count -gt $before) -and
    ((Get-Item -LiteralPath (Join-Path $latest.FullName 'database.dump')).Length -gt 0) -and
    (Test-Path -LiteralPath (Join-Path $latest.FullName 'files.tar.gz')) -and (Test-Path -LiteralPath (Join-Path $latest.FullName 'env'))
  } | Out-Null
  Invoke-Sql 'create table public.e2e_after_backup (id int)' | Out-Null
  Check 'marker table created after the backup' { (Invoke-Sql "select to_regclass('public.e2e_after_backup') is not null") -eq 't' } | Out-Null
  Check 'usertasks restore latest -Yes' { (Invoke-Ut @('restore', 'latest', '-Yes')).Code -eq 0 } | Out-Null
  Check 'restore removed the marker (database as at the backup)' { (Invoke-Sql "select to_regclass('public.e2e_after_backup') is null") -eq 't' } | Out-Null
  Check 'healthy after the restore' { Test-Healthy 60 } | Out-Null
}

function Step-Upgrade {
  $from = Get-StateValue 'USERTASKS_VERSION'
  $to = $ToVersion
  if (-not $to) { try { $to = (Invoke-RestMethod -UseBasicParsing "$(if ($ReleaseBase) { $ReleaseBase } else { 'https://github.com/homepresso/User-Tasks/releases' })/latest/download/release.json").version } catch { $to = '' } }
  if (-not $to -or -not $from -or $to -eq $from) { Skip 'upgrade' "nothing to upgrade to (installed $from, target '$to'): pass -FromVersion older than -ToVersion"; return }
  # The app container runs the image state.env names (versions may share one image, as the
  # 0.4.50/0.4.51 test releases do, so "a different image" is not checked).
  $stateImageRunning = {
    $c = Get-ServiceContainer 'app'
    if (-not $c) { return $false }
    $run = (& docker inspect --format '{{.Image}}' $c 2>$null) -join ''
    $want = (& docker image inspect --format '{{.Id}}' (Get-StateValue 'USERTASKS_IMAGE') 2>$null) -join ''
    return ($run -and $run -eq $want)
  }
  Check "$from healthy before the upgrade (the image state.env names)" { (Test-Healthy 120) -and (& $stateImageRunning) } | Out-Null

  # Forced failures, as install-e2e.sh: test images built here from the installed image
  # (USERTASKS_IMAGE_OVERRIDE makes `usertasks upgrade` use them for -ToVersion).
  #   bad-migrate: a migration that fails      -> nothing is switched
  #   bad-start:   a server that exits at once -> the code is rolled back
  $bad = Join-Path $Work 'bad-images'; New-Item -ItemType Directory -Force -Path $bad | Out-Null
  [IO.File]::WriteAllText((Join-Path $bad 'Dockerfile'), (@(
    'ARG BASE', 'FROM ${BASE} AS bad-start',
    'CMD ["node", "-e", "console.error(''win-e2e: this image fails on purpose''); process.exit(1)"]',
    'FROM ${BASE} AS bad-migrate',
    'COPY --chown=nextjs:nodejs 20991231000100_win_e2e_failing.sql /app/supabase/migrations/'
  ) -join "`n") + "`n")
  [IO.File]::WriteAllText((Join-Path $bad '20991231000100_win_e2e_failing.sql'), "-- win-e2e: fails on purpose`nselect 1 / 0;`n")
  $base = Get-StateValue 'USERTASKS_IMAGE'
  Check 'built the bad-start and bad-migrate test images' {
    $ok = $true
    foreach ($t in 'bad-start', 'bad-migrate') {
      $o = & docker build -q --build-arg "BASE=$base" --target $t -t "usertasks-e2e:$t" $bad 2>&1
      Add-Content -LiteralPath $Log -Value (@($o) -join "`n")
      if ($LASTEXITCODE -ne 0) { $ok = $false }
    }
    $ok
  } | Out-Null

  $env:USERTASKS_IMAGE_OVERRIDE = 'usertasks-e2e:bad-migrate'
  $script:BadOut = ''
  Check "a failing migration stops the upgrade to $to" { $r = Invoke-Ut @('upgrade', '-To', $to, '-Yes', '-SkipBackup'); $script:BadOut = $r.Out; $r.Code -ne 0 } | Out-Null
  Remove-Item Env:USERTASKS_IMAGE_OVERRIDE
  Check 'nothing switched after the failed migration (no code was switched)' { $script:BadOut -match 'no code was switched' } | Out-Null
  Check "state still $from, $from healthy, its image running (after the failed migration)" { ((Get-StateValue 'USERTASKS_VERSION') -eq $from) -and (Test-Healthy 120) -and (& $stateImageRunning) } | Out-Null

  $env:USERTASKS_IMAGE_OVERRIDE = 'usertasks-e2e:bad-start'
  $env:USERTASKS_UPGRADE_TIMEOUT = '60'
  $script:BadOut = ''
  Check "an upgrade to $to whose server does not start fails" { $r = Invoke-Ut @('upgrade', '-To', $to, '-Yes', '-SkipBackup'); $script:BadOut = $r.Out; $r.Code -ne 0 } | Out-Null
  Remove-Item Env:USERTASKS_IMAGE_OVERRIDE
  Remove-Item Env:USERTASKS_UPGRADE_TIMEOUT
  Check "code rolled back automatically (Rolled back: UserTasks $from is running again)" { $script:BadOut -match "Rolled back: UserTasks $([regex]::Escape($from)) is running again" } | Out-Null
  Check "state still $from, $from healthy, its image running (after the rollback)" { ((Get-StateValue 'USERTASKS_VERSION') -eq $from) -and (Test-Healthy 120) -and (& $stateImageRunning) } | Out-Null

  if ($UpgradeVia -eq 'installer') {
    Check "install.ps1 -Upgrade -Version $to (the new release's usertasks upgrade)" { (Invoke-Installer $to @('-Upgrade')).Code -eq 0 } | Out-Null
  } else {
    Check "usertasks upgrade -To $to -Yes" { (Invoke-Ut @('upgrade', '-To', $to, '-Yes')).Code -eq 0 } | Out-Null
  }
  Check "state records $to (previous: $from)" { ((Get-StateValue 'USERTASKS_VERSION') -eq $to) -and ((Get-StateValue 'USERTASKS_PREVIOUS_VERSION') -eq $from) } | Out-Null
  Check "healthy on $to, the image state.env names running" { (Test-Healthy 120) -and (& $stateImageRunning) } | Out-Null
  Check 'the upgrade took a backup first' { @(Get-ChildItem -Directory -LiteralPath (Join-Path $Dir 'backups') -Filter "*-before-$to").Count -ge 1 } | Out-Null
  Check "bin\usertasks.ps1 is the $to wrapper" { (Get-FileHash -LiteralPath (Join-Path $Bin 'usertasks.ps1')).Hash -eq (Get-FileHash -LiteralPath (Join-Path $Dir "releases\$to\usertasks.ps1")).Hash } | Out-Null
  Check 'upgrade to the same version is a no-op' { $r = Invoke-Ut @('upgrade', '-To', $to, '-Yes'); ($r.Code -eq 0) -and ($r.Out -match 'already installed') } | Out-Null
  Check "downgrade to $from refused without -AllowDowngrade" { $r = Invoke-Ut @('upgrade', '-To', $from, '-Yes'); ($r.Code -ne 0) -and ($r.Out -match 'older than') } | Out-Null
}

function Step-Config {
  $n = @(Get-ChildItem -LiteralPath (Join-Path $Dir 'backups') -Filter 'env.*' -ErrorAction SilentlyContinue).Count
  Check 'usertasks config -Preset standalone -Yes' { (Invoke-Ut @('config', '-Preset', 'standalone', '-Yes')).Code -eq 0 } | Out-Null
  Check 'config kept a copy of the previous .env' { @(Get-ChildItem -LiteralPath (Join-Path $Dir 'backups') -Filter 'env.*').Count -gt $n } | Out-Null
  Check 'healthy after config' { Test-Healthy 60 } | Out-Null
}

function Step-Uninstall {
  Invoke-Sql 'create table if not exists public.e2e_keep (id int)' | Out-Null
  Check 'usertasks uninstall -Yes (keep data)' { (Invoke-Ut @('uninstall', '-Yes')).Code -eq 0 } | Out-Null
  Check 'containers removed' { -not (& docker ps -q --filter "label=com.docker.compose.project=$Project" 2>$null) } | Out-Null
  Check 'data volume kept' { Test-Volume "$($Project)_pgdata" } | Out-Null
  Check '.env and state kept, marked uninstalled' { (Test-Path -LiteralPath (Join-Path $Dir '.env')) -and (Get-StateValue 'USERTASKS_UNINSTALLED') } | Out-Null
  Check 'bin removed from the user PATH' { (Get-UserPath) -notcontains $Bin } | Out-Null
}

function Step-Reinstall {
  Check 'the installer into the same folder' { (Invoke-Installer (Get-StateValue 'USERTASKS_VERSION')).Code -eq 0 } | Out-Null
  Check 'healthy after the reinstall' { Test-Healthy 60 } | Out-Null
  Check 'the reinstall found the kept data' { (Invoke-Sql "select to_regclass('public.e2e_keep') is not null") -eq 't' } | Out-Null
}

function Step-Purge {
  $script:PurgeOut = ''
  Check 'usertasks uninstall -Purge -Yes' { $r = Invoke-Ut @('uninstall', '-Purge', '-Yes'); $script:PurgeOut = $r.Out; $r.Code -eq 0 } | Out-Null
  Check 'no "The batch file cannot be found"' { $script:PurgeOut -notmatch 'batch file cannot be found' } | Out-Null
  Check 'volumes removed' { -not (Test-Volume "$($Project)_pgdata") } | Out-Null
  Check 'the install folder is gone (within 90 s)' { $deadline = (Get-Date).AddSeconds(90); while ((Test-Path -LiteralPath $Dir) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }; -not (Test-Path -LiteralPath $Dir) } | Out-Null
}

# -- run ----------------------------------------------------------------------

$psv = (& $ShellExe -NoProfile -Command '$PSVersionTable.PSVersion.ToString()' 2>$null) -join ''
$dockerV = (& docker version --format '{{.Server.Version}}' 2>$null) -join ''
$os = ''; try { $os = (Get-CimInstance Win32_OperatingSystem).Caption + ' ' + (Get-CimInstance Win32_OperatingSystem).Version } catch { $os = [Environment]::OSVersion.VersionString }
Write-Host ''
Write-Host "UserTasks Windows e2e: $($Steps -join ', ')" -ForegroundColor White
Write-Host "  shell $ShellExe ($psv), Docker $dockerV, $os"
Write-Host "  dir '$Dir', port $Port, project $Project, from '$FromVersion' to '$ToVersion'"
Write-Host "  installer $Installer"
Write-Host "  log $Log"
Write-Host ''

$started = Get-Date
$stepTimes = [ordered]@{}
try {
  foreach ($s in $Steps) {
    $script:CurrentStep = $s
    Write-Host "== $s" -ForegroundColor Cyan
    $sw = [Diagnostics.Stopwatch]::StartNew()
    try { & "Step-$((Get-Culture).TextInfo.ToTitleCase($s))" } catch { Add-Result 'step crashed' 'FAIL' 0 $_.Exception.Message }
    $sw.Stop(); $stepTimes[$s] = [math]::Round($sw.Elapsed.TotalSeconds, 1)
  }
} finally {
  # A full run leaves nothing behind (as install-e2e.sh); -Only and -Keep leave the install.
  if (-not $Keep -and $Only.Count -eq 0 -and (Test-Path -LiteralPath (Join-Path $Dir 'state.env'))) {
    Write-Host 'Cleaning up (uninstall -Purge; -Keep keeps the install)'
    Invoke-Ut @('uninstall', '-Purge', '-Yes') | Out-Null
  }
}

$pass = @($Results | Where-Object { $_.Result -eq 'PASS' }).Count
$fail = @($Results | Where-Object { $_.Result -eq 'FAIL' }).Count
$skip = @($Results | Where-Object { $_.Result -eq 'SKIP' }).Count
$total = [math]::Round(((Get-Date) - $started).TotalSeconds)

Write-Host ''
Write-Host ('{0,-6} {1,-10} {2,8}  {3}' -f 'Result', 'Step', 'Seconds', 'Check')
Write-Host ('{0,-6} {1,-10} {2,8}  {3}' -f '------', '----', '-------', '-----')
foreach ($r in $Results) {
  $color = 'Green'; if ($r.Result -eq 'FAIL') { $color = 'Red' } elseif ($r.Result -eq 'SKIP') { $color = 'Yellow' }
  Write-Host ('{0,-6} {1,-10} {2,8:N1}  {3}' -f $r.Result, $r.Step, $r.Seconds, $r.Check) -ForegroundColor $color
}
Write-Host ''
Write-Host "win-e2e: $pass passed, $fail failed, $skip skipped in $total s (log: $Log, report: $Report)"

# Markdown report.
$md = New-Object System.Collections.Generic.List[string]
$md.Add('# UserTasks Windows installer e2e')
$md.Add('')
$md.Add("- Date: $((Get-Date).ToString('yyyy-MM-dd HH:mm')) (local)")
$md.Add("- Machine: $os, $env:COMPUTERNAME")
$md.Add("- Shell: ``$ShellExe`` ($psv); runner: PowerShell $($PSVersionTable.PSVersion)")
$md.Add("- Docker: $dockerV")
$md.Add("- Installer: ``$Installer``")
$md.Add("- From ``$FromVersion`` to ``$ToVersion`` (upgrade via $UpgradeVia); dir ``$Dir``; port $Port; project ``$Project``")
if ($ReleaseBase) { $md.Add("- Release base: $ReleaseBase") }
$md.Add("- Result: **$pass passed, $fail failed, $skip skipped** in $total s")
$md.Add('')
$md.Add('| Step | Seconds |')
$md.Add('| --- | ---: |')
foreach ($k in $stepTimes.Keys) { $md.Add("| $k | $($stepTimes[$k]) |") }
$md.Add('')
$md.Add('| Result | Step | Check | Seconds | Note |')
$md.Add('| --- | --- | --- | ---: | --- |')
foreach ($r in $Results) { $md.Add("| $($r.Result) | $($r.Step) | $($r.Check.Replace('|', '\|')) | $($r.Seconds) | $($r.Note.Replace('|', '\|')) |") }
$md.Add('')
$md.Add("Log: ``$Log``")
$reportDir = Split-Path -Parent ([IO.Path]::GetFullPath($Report))
if ($reportDir) { New-Item -ItemType Directory -Force -Path $reportDir | Out-Null }
[IO.File]::WriteAllText([IO.Path]::GetFullPath($Report), (($md -join "`r`n") + "`r`n"))

if ($fail -gt 0) { exit 1 }
exit 0
