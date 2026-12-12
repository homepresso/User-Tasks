# Pester 5 tests of the pure functions in deploy/install/usertasks.ps1 (the Windows
# `usertasks` command). Dot-sourcing the script defines its functions without running a
# command. Runs under Windows PowerShell 5.1 and PowerShell 7 (CI: installer-windows.yml):
#
#   Invoke-Pester -Path deploy/install/test -Output Detailed
#
# Docker is not used. Tests marked "Windows" need cmd.exe / Windows paths and are
# skipped elsewhere.

BeforeAll {
  $script:Wrapper = (Resolve-Path (Join-Path $PSScriptRoot '..\usertasks.ps1')).Path
  . $script:Wrapper
  # Fail exits the process; in tests it throws instead.
  function Fail([string]$m) { throw "FAIL: $m" }
  function Warn([string]$m) { $script:Warnings += , $m }
  $script:Warnings = @()
  $script:Shell = (Get-Process -Id $PID).Path
  $script:IsWin = ($env:OS -eq 'Windows_NT')
  function New-TestDir {
    $d = Join-Path ([IO.Path]::GetTempPath()) ('ut-pester-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $d | Out-Null
    return (Resolve-Path $d).Path
  }
  # Invoke-Child <code>: run PowerShell code in a new process of this shell; returns @{ Code; Out }.
  function Invoke-Child([string]$code) {
    $enc = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($code))
    $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & $script:Shell -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand $enc 2>&1 } finally { $ErrorActionPreference = $eap }
    return @{ Code = $LASTEXITCODE; Out = (ConvertTo-PlainText $out) }
  }
}

Describe 'dot-sourcing' {
  It 'defines the functions without running a command' {
    Get-Command Invoke-Upgrade -CommandType Function | Should -Not -BeNullOrEmpty
    Get-Command Enter-Lock -CommandType Function | Should -Not -BeNullOrEmpty
  }
  It 'runs no command when dot-sourced in a new process (no "no UserTasks install found")' {
    $r = Invoke-Child ". '$($script:Wrapper)'; 'loaded'; exit 0"
    $r.Code | Should -Be 0
    $r.Out | Should -Match 'loaded'
    $r.Out | Should -Not -Match 'no UserTasks install found'
  }
}

Describe 'env files' {
  BeforeEach { $script:T = New-TestDir; $script:F = Join-Path $script:T 'test.env' }
  AfterEach { Remove-Item -Recurse -Force $script:T -ErrorAction SilentlyContinue }

  It 'reads and writes values without touching other lines' {
    [IO.File]::WriteAllText($script:F, "A=1`nEMAIL_FROM=UserTasks <noreply@usertasks.local>`nB=`$(touch pwned)`n")
    Set-EnvValue 'A' '2' $script:F
    Set-EnvValue 'C' 'x y' $script:F
    Get-EnvValue 'EMAIL_FROM' $script:F | Should -Be 'UserTasks <noreply@usertasks.local>'
    Get-EnvValue 'B' $script:F | Should -Be '$(touch pwned)'
    [IO.File]::ReadAllText($script:F) | Should -Be "A=2`nEMAIL_FROM=UserTasks <noreply@usertasks.local>`nB=`$(touch pwned)`nC=x y`n"
  }
  It 'reads a file with CRLF line ends (edited in Notepad) and writes LF' {
    [IO.File]::WriteAllText($script:F, "APP_PORT=3000`r`nAPP_URL=http://localhost:3000`r`nQ=`"quoted`"`r`n")
    Get-EnvValue 'APP_PORT' $script:F | Should -Be '3000'
    Get-EnvValue 'APP_URL' $script:F | Should -Be 'http://localhost:3000'
    Get-EnvValue 'Q' $script:F | Should -Be 'quoted'
    Set-EnvValue 'APP_PORT' '8080' $script:F
    [IO.File]::ReadAllText($script:F) | Should -Be "APP_PORT=8080`nAPP_URL=http://localhost:3000`nQ=`"quoted`"`n"
  }
  It 'keeps = signs in values and the last of repeated keys' {
    [IO.File]::WriteAllText($script:F, "DATABASE_URL=postgresql://u:p@h/db?a=b`nK=1`nK=2`n")
    Get-EnvValue 'DATABASE_URL' $script:F | Should -Be 'postgresql://u:p@h/db?a=b'
    Get-EnvValue 'K' $script:F | Should -Be '2'
    Set-EnvValue 'K' '3' $script:F
    [IO.File]::ReadAllText($script:F) | Should -Be "DATABASE_URL=postgresql://u:p@h/db?a=b`nK=3`n"
  }
  It 'returns empty for a missing file or key' {
    Get-EnvValue 'X' (Join-Path $script:T 'none.env') | Should -Be ''
    [IO.File]::WriteAllText($script:F, "A=1`n")
    Get-EnvValue 'AB' $script:F | Should -Be ''
  }
}

Describe 'Compare-Version' {
  It 'compares <a> and <b> as <want>' -TestCases @(
    @{ a = '0.1.0'; b = '0.1.0'; want = 0 }, @{ a = '0.2.0'; b = '0.1.9'; want = 1 }, @{ a = '0.1.10'; b = '0.1.9'; want = 1 },
    @{ a = '1.0.0'; b = '1.0.0-rc.1'; want = 1 }, @{ a = '1.0.0-rc.1'; b = '1.0.0'; want = -1 }, @{ a = '0.9.9'; b = '1.0.0'; want = -1 },
    @{ a = '0.4.7'; b = '0.4.6'; want = 1 }, @{ a = '1.0.0'; b = '0.4.7'; want = 1 }, @{ a = '0.4.7'; b = '1.0.0'; want = -1 },
    @{ a = '1.0.0'; b = '0.4.10'; want = 1 }, @{ a = '1.0.1'; b = '1.0.0'; want = 1 }
  ) {
    param($a, $b, $want)
    Compare-Version $a $b | Should -Be $want
  }
  It 'accepts release versions only' {
    Test-Version '1.2.3' | Should -BeTrue
    Test-Version '1.2.3-rc.1' | Should -BeTrue
    Test-Version '1.2.3;x' | Should -BeFalse
    Test-Version 'v1.2.3' | Should -BeFalse
  }
}

Describe 'ports: busy and Windows-reserved (excluded) ranges' {
  BeforeAll {
    $script:Netsh = @(
      '',
      'Protocol tcp Port Exclusion Ranges',
      '',
      'Start Port    End Port',
      '----------    --------',
      '      2869        2869',
      '      5357        5357',
      '     49709       49808',
      '     50000       50059     *',
      '',
      '* - Administered port exclusions.',
      ''
    )
  }
  It 'parses netsh excludedportrange output' {
    $r = ConvertFrom-ExcludedPortRange $script:Netsh
    $r.Count | Should -Be 4
    $r[2][0] | Should -Be 49709
    $r[2][1] | Should -Be 49808
    $r[3][0] | Should -Be 50000
  }
  It 'parses output with no ranges as an empty list (not unknown)' {
    $r = ConvertFrom-ExcludedPortRange @('Protocol tcp Port Exclusion Ranges', '', 'Start Port    End Port', '----------    --------', '')
    $null -eq $r | Should -BeFalse
    @($r).Count | Should -Be 0
  }
  It 'finds the range holding a port' {
    $r = ConvertFrom-ExcludedPortRange $script:Netsh
    Find-ExcludedPortRange 50010 $r | Should -Be '50000-50059'
    Find-ExcludedPortRange 5357 $r | Should -Be '5357-5357'
    Find-ExcludedPortRange 3000 $r | Should -Be ''
    Find-ExcludedPortRange 49808 $r | Should -Be '49709-49808'
    Find-ExcludedPortRange 49809 $r | Should -Be ''
  }
  It 'explains a reserved port with the netsh command to look' {
    $r = ConvertFrom-ExcludedPortRange $script:Netsh
    $p = Get-PortProblem 50001 $r
    $p | Should -Match 'reserved by Windows'
    $p | Should -Match '50000-50059'
    $p | Should -Match 'excludedportrange'
  }
  It 'flags out-of-range numbers' {
    Get-PortProblem 0 @() | Should -Match 'not a port'
    Get-PortProblem 70000 @() | Should -Match 'not a port'
  }
  It 'flags a port something listens on' {
    $l = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
    $l.Start()
    try {
      $port = $l.LocalEndpoint.Port
      Test-PortBusy $port | Should -BeTrue
      Get-PortProblem $port @() | Should -Be 'is in use'
    } finally { $l.Stop() }
  }
  It 'treats a machine where netsh cannot run as unknown (no ranges, no error)' {
    if ($script:IsWin) {
      $r = Get-ExcludedPortRange
      ($null -eq $r -or $r -is [array]) | Should -BeTrue
    } else {
      Get-ExcludedPortRange | Should -BeNullOrEmpty
      Find-ExcludedPortRange 50000 | Should -Be ''
    }
  }
}

Describe 'the lock' {
  BeforeEach { $script:T = New-TestDir; $script:Dir = $script:T; $script:LockDir = ''; $script:Warnings = @(); Remove-Item Env:USERTASKS_LOCK_TOKEN -ErrorAction SilentlyContinue }
  AfterEach { Remove-Item -Recurse -Force $script:T -ErrorAction SilentlyContinue }

  It 'stale: the owner process is gone' {
    $o = @{ Pid = 4242; Started = (Get-Date).ToUniversalTime().AddMinutes(-1); Token = 'x' }
    Get-StaleLockReason $o ((Get-Date).ToUniversalTime()) $null | Should -Match 'no longer running'
  }
  It 'not stale: the owner process runs and started before the lock' {
    $now = (Get-Date).ToUniversalTime()
    $o = @{ Pid = 4242; Started = $now.AddMinutes(-5); Token = 'x' }
    Get-StaleLockReason $o $now @{ StartTime = $now.AddMinutes(-6); Name = 'powershell' } | Should -Be ''
  }
  It 'not stale: a long-running PowerShell owner (a big upgrade)' {
    $now = (Get-Date).ToUniversalTime()
    $o = @{ Pid = 4242; Started = $now.AddHours(-5); Token = 'x' }
    Get-StaleLockReason $o $now @{ StartTime = $now.AddHours(-6); Name = 'pwsh' } | Should -Be ''
  }
  It 'stale: the pid was reused by a later process' {
    $now = (Get-Date).ToUniversalTime()
    $o = @{ Pid = 4242; Started = $now.AddHours(-1); Token = 'x' }
    Get-StaleLockReason $o $now @{ StartTime = $now.AddMinutes(-10); Name = 'powershell' } | Should -Match 'no longer the command'
  }
  It 'stale: older than 2 hours and the pid is not PowerShell' {
    $now = (Get-Date).ToUniversalTime()
    $o = @{ Pid = 4242; Started = $now.AddHours(-3); Token = 'x' }
    Get-StaleLockReason $o $now @{ StartTime = $null; Name = 'chrome' } | Should -Match '3 hours old'
  }
  It 'an older wrapper''s lock (no owner): stale only after 2 hours' {
    $now = (Get-Date).ToUniversalTime()
    Get-StaleLockReason @{ Pid = 0; Started = $now.AddMinutes(-30); Token = '' } $now $null | Should -Be ''
    Get-StaleLockReason @{ Pid = 0; Started = $now.AddHours(-2.5); Token = '' } $now $null | Should -Match 'hours old'
  }
  It 'Enter-Lock writes the owner (pid, start, token) and Exit-Lock removes it' {
    Enter-Lock
    $o = Read-LockOwner (Join-Path $script:T '.lock')
    $o.Pid | Should -Be $PID
    $o.Token | Should -Not -BeNullOrEmpty
    ((Get-Date).ToUniversalTime() - $o.Started).TotalMinutes | Should -BeLessThan 2
    Exit-Lock
    Test-Path (Join-Path $script:T '.lock') | Should -BeFalse
  }
  It 'Enter-Lock refuses a live lock with a clear message' {
    $l = Join-Path $script:T '.lock'; New-Item -ItemType Directory $l | Out-Null
    [IO.File]::WriteAllText((Join-Path $l 'owner'), "pid=$PID`nstarted=$((Get-Date).ToUniversalTime().ToString('o'))`ntoken=t`n")
    { Enter-Lock } | Should -Throw -ExpectedMessage "*another usertasks command is running (process $PID*remove the folder*"
  }
  It 'Enter-Lock clears a stale lock left by a process that is gone' {
    $p = Start-Process -FilePath $script:Shell -ArgumentList '-NoProfile', '-Command', 'exit 0' -PassThru
    $p.WaitForExit()
    $l = Join-Path $script:T '.lock'; New-Item -ItemType Directory $l | Out-Null
    [IO.File]::WriteAllText((Join-Path $l 'owner'), "pid=$($p.Id)`nstarted=$((Get-Date).ToUniversalTime().AddMinutes(-1).ToString('o'))`ntoken=old`n")
    Enter-Lock
    (Read-LockOwner $l).Pid | Should -Be $PID
    ($script:Warnings -join ' ') | Should -Match 'stale lock'
    Exit-Lock
  }
  It 'Enter-Lock takes over a lock handed over by usertasks upgrade (token)' {
    $l = Join-Path $script:T '.lock'; New-Item -ItemType Directory $l | Out-Null
    [IO.File]::WriteAllText((Join-Path $l 'owner'), "pid=$PID`nstarted=$((Get-Date).ToUniversalTime().ToString('o'))`ntoken=handover`n")
    $env:USERTASKS_LOCK_TOKEN = 'handover'
    try { Enter-Lock } finally { Remove-Item Env:USERTASKS_LOCK_TOKEN }
    $script:LockDir | Should -Be ''
    Exit-Lock
    Test-Path $l | Should -BeTrue
  }
}

Describe 'exit inside try still runs finally (Fail -> exit 1 releases the lock)' {
  It 'in <name>' -TestCases @(
    @{ name = 'this PowerShell'; exe = '' },
    @{ name = 'Windows PowerShell 5.1'; exe = 'powershell.exe' }
  ) {
    param($name, $exe)
    if (-not $exe) { $exe = $script:Shell }
    if (-not (Get-Command $exe -ErrorAction SilentlyContinue)) { Set-ItResult -Skipped -Because "$exe is not here"; return }
    $t = New-TestDir
    try {
      $marker = Join-Path $t 'finally-ran'
      $script = Join-Path $t 'exit-in-try.ps1'
      [IO.File]::WriteAllText($script, "`$ErrorActionPreference = 'Stop'`nfunction Fail([string]`$m) { Write-Host `$m; exit 1 }`ntry { Fail 'stop' } finally { [IO.File]::WriteAllText('$marker', 'yes') }`n")
      $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
      try { & $exe -NoProfile -ExecutionPolicy Bypass -File $script *> $null } finally { $ErrorActionPreference = $eap }
      $LASTEXITCODE | Should -Be 1
      Test-Path $marker | Should -BeTrue
    } finally { Remove-Item -Recurse -Force $t -ErrorAction SilentlyContinue }
  }
}

Describe 'service choices with -NonInteractive (environment variables)' {
  BeforeEach {
    $env:USERTASKS_NONINTERACTIVE = '1'
    foreach ($k in 'USERTASKS_PRESET_CHOICE', 'USERTASKS_DATABASE_URL', 'USERTASKS_SUPABASE_URL', 'USERTASKS_SUPABASE_ANON_KEY', 'USERTASKS_SUPABASE_SERVICE_ROLE_KEY') { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
    $script:Preset = ''
  }
  AfterEach {
    foreach ($k in 'USERTASKS_NONINTERACTIVE', 'USERTASKS_PRESET_CHOICE', 'USERTASKS_DATABASE_URL', 'USERTASKS_SUPABASE_URL', 'USERTASKS_SUPABASE_ANON_KEY', 'USERTASKS_SUPABASE_SERVICE_ROLE_KEY') { Remove-Item "Env:$k" -ErrorAction SilentlyContinue }
  }
  It 'defaults to everything in containers' {
    Read-Profile
    $script:Preset | Should -Be 'standalone'
    $script:Profiles | Should -Be 'standalone'
    $script:Answers.Db | Should -Be 'bundled'
    $script:Answers.Storage | Should -Be 'minio'
    Get-ExternalAreas | Should -Be ''
  }
  It 'keeps the preset an install already has' {
    $script:Preset = 'postgres'
    $env:USERTASKS_DATABASE_URL = 'postgresql://u:p@db:5432/x'
    Read-Profile
    $script:Preset | Should -Be 'postgres'
  }
  It 'postgres: your own database from USERTASKS_DATABASE_URL' {
    $env:USERTASKS_PRESET_CHOICE = 'postgres'
    $env:USERTASKS_DATABASE_URL = 'postgresql://u:p@db.example:5432/x'
    Read-Profile
    $script:Answers.Db | Should -Be 'own'
    $script:Answers.DbUrl | Should -Be 'postgresql://u:p@db.example:5432/x'
    (Get-FallbackEnv)['DATABASE_URL'] | Should -Be 'postgresql://u:p@db.example:5432/x'
    Get-ExternalAreas | Should -Be 'database'
  }
  It 'postgres without a connection string stops' {
    $env:USERTASKS_PRESET_CHOICE = '2'
    { Read-Profile } | Should -Throw -ExpectedMessage '*postgresql://*'
  }
  It 'supabase: needs the URL, keys and connection string' {
    $env:USERTASKS_PRESET_CHOICE = 'supabase'
    { Read-Profile } | Should -Throw -ExpectedMessage '*Supabase URL*'
    $env:USERTASKS_SUPABASE_URL = 'https://abc.supabase.co'; $env:USERTASKS_SUPABASE_ANON_KEY = 'anon'
    $env:USERTASKS_SUPABASE_SERVICE_ROLE_KEY = 'svc'; $env:USERTASKS_DATABASE_URL = 'postgresql://postgres:p@db.abc.supabase.co:5432/postgres'
    Read-Profile
    $script:Profiles | Should -Be ''
    $script:Answers.Db | Should -Be 'supabase'
    (Get-FallbackEnv)['DB_PROVIDER'] | Should -Be 'supabase'
    Get-ExternalAreas | Should -Be 'database,supabase'
  }
  It 'refuses an unknown choice' {
    $env:USERTASKS_PRESET_CHOICE = 'cloud'
    { Read-Profile } | Should -Throw -ExpectedMessage '*unknown choice cloud*'
  }
}

Describe 'captured 2>&1 output as plain text' {
  It 'keeps the message of ErrorRecords and drops their decoration' {
    $er = New-Object Management.Automation.ErrorRecord((New-Object Exception 'Wrote /work/.env.profile'), 'NativeCommandError', 'NotSpecified', $null)
    ConvertTo-PlainText @('first', $er, 'last') | Should -Be "first`nWrote /work/.env.profile`nlast"
  }
  It 'renders a native program''s stderr lines as text' {
    $eap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    try { $out = & $script:Shell -NoProfile -Command "[Console]::Error.WriteLine('err line'); [Console]::Out.WriteLine('out line')" 2>&1 } finally { $ErrorActionPreference = $eap }
    $t = ConvertTo-PlainText $out
    $t | Should -Match 'err line'
    $t | Should -Match 'out line'
    $t | Should -Not -Match 'CategoryInfo|NativeCommandError|FullyQualifiedErrorId'
  }
}

Describe 'bin\usertasks.cmd' {
  It 'quotes the script path and follows each PowerShell line with exit /b %errorlevel%' {
    foreach ($pwsh in $false, $true) {
      $c = Get-WrapperCmd $pwsh
      $c | Should -Match "^@echo off`r`n"
      $lines = $c -split "`r`n"
      for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match '-File') {
          $lines[$i] | Should -Match '-File "%~dp0usertasks\.ps1" %\*$'
          $lines[$i + 1] | Should -Be 'exit /b %errorlevel%'
        }
      }
    }
    Get-WrapperCmd $false | Should -Not -Match 'pwsh'
    Get-WrapperCmd $true | Should -Match 'where pwsh\.exe >nul 2>nul \|\| goto ps51'
  }
  It 'matches deploy/install/usertasks.cmd (the copy in the release)' {
    [IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\usertasks.cmd')) | Should -Be (Get-WrapperCmd $false)
  }
  It 'Windows: passes arguments and the exit code; uninstall -Purge removes it without a cmd error' {
    if (-not $script:IsWin) { Set-ItResult -Skipped -Because 'needs cmd.exe'; return }
    $t = New-TestDir
    try {
      $bin = Join-Path $t 'install dir\bin'; New-Item -ItemType Directory -Force $bin | Out-Null
      $log = Join-Path $t 'args.txt'
      [IO.File]::WriteAllText((Join-Path $bin 'usertasks.cmd'), (Get-WrapperCmd $false))
      [IO.File]::WriteAllText((Join-Path $bin 'usertasks.ps1'), "[IO.File]::WriteAllText('$log', (`$args -join '|'))`nif (`$args[0] -eq 'purge') { . '$($script:Wrapper)'; `$null = Remove-InstallFolder (Split-Path -Parent `$PSScriptRoot) }`nexit 7`n")
      $err = Join-Path $t 'stderr.txt'; $so = Join-Path $t 'stdout.txt'
      # cmd /s /c ""<batch>" <args>": the command line goes to cmd.exe exactly as written here.
      $p = Start-Process -FilePath cmd.exe -ArgumentList ('/d /s /c ""' + "$bin\usertasks.cmd" + '" status "a b" -Yes"') -Wait -PassThru -NoNewWindow -RedirectStandardError $err -RedirectStandardOutput $so
      $p.ExitCode | Should -Be 7
      [IO.File]::ReadAllText($log) | Should -Be 'status|a b|-Yes'
      $p = Start-Process -FilePath cmd.exe -ArgumentList ('/d /s /c ""' + "$bin\usertasks.cmd" + '" purge"') -Wait -PassThru -NoNewWindow -RedirectStandardError $err -RedirectStandardOutput $so
      $p.ExitCode | Should -Be 7
      ((Get-Content -Raw $err) + (Get-Content -Raw $so)) | Should -Not -Match 'cannot be found|cannot find'
      $deadline = (Get-Date).AddSeconds(60)
      while ((Test-Path $bin) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
      Test-Path (Split-Path -Parent $bin) | Should -BeFalse
    } finally { Remove-Item -Recurse -Force $t -ErrorAction SilentlyContinue }
  }
}

Describe 'bin\usertasks.cmd rewritten while the older one runs it (upgrade from 0.4.6 or earlier)' {
  It 'the reader of the older file stops at exit /b %errorlevel%: no stray command, the exit code kept' {
    if (-not $script:IsWin) { Set-ItResult -Skipped -Because 'needs cmd.exe'; return }
    $t = New-TestDir
    try {
      $cmdFile = Join-Path $t 'usertasks.cmd'
      [IO.File]::WriteAllText($cmdFile, $script:LegacyWrapperCmd)
      [IO.File]::WriteAllText((Join-Path $t 'usertasks.ps1'), ". '$($script:Wrapper)'`n[IO.File]::WriteAllText('$cmdFile', (Get-WrapperCmd `$false))`nexit 6`n")
      $err = Join-Path $t 'stderr.txt'; $so = Join-Path $t 'stdout.txt'
      $p = Start-Process -FilePath cmd.exe -ArgumentList ('/d /s /c ""' + $cmdFile + '" upgrade -Yes"') -Wait -PassThru -NoNewWindow -RedirectStandardError $err -RedirectStandardOutput $so
      $p.ExitCode | Should -Be 6
      ((Get-Content -Raw $err) + (Get-Content -Raw $so)) | Should -Not -Match 'not recognized'
      [IO.File]::ReadAllText($cmdFile) | Should -Be (Get-WrapperCmd $false)
    } finally { Remove-Item -Recurse -Force $t -ErrorAction SilentlyContinue }
  }
}

Describe 'uninstall -Purge removes the folder after the command ends' {
  It 'Windows: everything but bin\ at once, then bin\ and the folder from the helper' {
    if (-not $script:IsWin) { Set-ItResult -Skipped -Because 'Windows only (elsewhere the folder is removed at once)'; return }
    $t = New-TestDir
    $d = Join-Path $t 'user tasks'
    New-Item -ItemType Directory -Force (Join-Path $d 'bin'), (Join-Path $d 'backups') | Out-Null
    'x' | Set-Content (Join-Path $d 'bin\usertasks.cmd'); 'y' | Set-Content (Join-Path $d '.env')
    $r = Invoke-Child ". '$($script:Wrapper)'; `$r = Remove-InstallFolder '$d'; if (Test-Path '$d\.env') { exit 3 }; if (-not (Test-Path '$d\bin')) { exit 4 }; exit 0"
    $r.Code | Should -Be 0
    $deadline = (Get-Date).AddSeconds(90)
    while ((Test-Path $d) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
    Test-Path $d | Should -BeFalse
    Remove-Item -Recurse -Force $t -ErrorAction SilentlyContinue
  }
}

Describe 'upgrade hands over to the new release''s usertasks.ps1' {
  BeforeEach { $script:T = New-TestDir; Remove-Item Env:USERTASKS_UPGRADE_HANDOFF -ErrorAction SilentlyContinue }
  AfterEach { Remove-Item -Recurse -Force $script:T -ErrorAction SilentlyContinue; Remove-Item Env:USERTASKS_UPGRADE_HANDOFF -ErrorAction SilentlyContinue }

  It 'runs the new wrapper with the same arguments, the marker, the folder and the lock token' {
    $rel = Join-Path $script:T "releases\9.9.9"
    New-Item -ItemType Directory -Force $rel | Out-Null
    $log = Join-Path $script:T 'handoff.txt'
    [IO.File]::WriteAllText((Join-Path $rel 'usertasks.ps1'), "# USERTASKS_UPGRADE_HANDOFF`n[IO.File]::WriteAllText('$log', ((`$args -join '|') + ';' + `$env:USERTASKS_UPGRADE_HANDOFF + ';' + `$env:USERTASKS_DIR + ';' + `$env:USERTASKS_LOCK_TOKEN))`nexit 4`n")
    $r = Invoke-Child ". '$($script:Wrapper)'; `$script:Dir = '$($script:T)'; `$script:LockToken = 'tok'; Invoke-UpgradeHandoff '9.9.9' @('-Yes', '-SkipBackup'); exit 99"
    $r.Code | Should -Be 4
    [IO.File]::ReadAllText($log) | Should -Be "upgrade|-Yes|-SkipBackup|-To|9.9.9;9.9.9;$($script:T);tok"
  }
  It 'does not hand over again (marker set), nor to an identical or too-old wrapper' {
    $script:Dir = $script:T
    $rel = Join-Path $script:T "releases\9.9.9"; New-Item -ItemType Directory -Force $rel | Out-Null
    [IO.File]::WriteAllText((Join-Path $rel 'usertasks.ps1'), "# an older wrapper`nexit 4`n")
    Invoke-UpgradeHandoff '9.9.9' @() | Should -BeNullOrEmpty
    Copy-Item $script:Wrapper (Join-Path $rel 'usertasks.ps1') -Force
    Invoke-UpgradeHandoff '9.9.9' @() | Should -BeNullOrEmpty
    $env:USERTASKS_UPGRADE_HANDOFF = '9.9.9'
    [IO.File]::WriteAllText((Join-Path $rel 'usertasks.ps1'), "# USERTASKS_UPGRADE_HANDOFF`nexit 4`n")
    Invoke-UpgradeHandoff '9.9.9' @() | Should -BeNullOrEmpty
  }
}

Describe 'tar' {
  It 'Windows: uses System32\tar.exe (bsdtar), not a GNU tar on PATH' {
    if (-not $script:IsWin) { Set-ItResult -Skipped -Because 'Windows only'; return }
    Get-TarExe | Should -Be (Join-Path $env:SystemRoot 'System32\tar.exe')
  }
  It 'unpacks an archive through the tar function' {
    $t = New-TestDir
    try {
      $src = Join-Path $t 'src'; New-Item -ItemType Directory $src | Out-Null
      'hello' | Set-Content (Join-Path $src 'a.txt')
      $out = Join-Path $t 'out dir'; New-Item -ItemType Directory $out | Out-Null
      & tar -czf (Join-Path $t 'x.tar.gz') -C $src a.txt
      $LASTEXITCODE | Should -Be 0
      & tar -xzf (Join-Path $t 'x.tar.gz') -C $out
      $LASTEXITCODE | Should -Be 0
      (Get-Content (Join-Path $out 'a.txt')) | Should -Be 'hello'
    } finally { Remove-Item -Recurse -Force $t -ErrorAction SilentlyContinue }
  }
}
