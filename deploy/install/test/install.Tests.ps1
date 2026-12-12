# Pester 5 tests of deploy/install/install.ps1 (the Windows one-line installer). The
# installer runs Invoke-UserTasksInstall on its last line, so the tests load only its
# top-level function definitions (parsed, not run). Windows PowerShell 5.1 and PowerShell 7.
#
#   Invoke-Pester -Path deploy/install/test -Output Detailed

BeforeAll {
  $script:Installer = (Resolve-Path (Join-Path $PSScriptRoot '..\install.ps1')).Path
  $tokens = $null; $errors = $null
  $ast = [Management.Automation.Language.Parser]::ParseFile($script:Installer, [ref]$tokens, [ref]$errors)
  if ($errors) { throw "install.ps1 does not parse: $($errors[0])" }
  foreach ($f in $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] }, $false)) {
    . ([scriptblock]::Create($f.Extent.Text))
  }
  # The release key variable the functions read.
  foreach ($a in $ast.FindAll({ param($n) $n -is [Management.Automation.Language.AssignmentStatementAst] -and $n.Parent.Parent -eq $ast }, $false)) {
    . ([scriptblock]::Create($a.Extent.Text))
  }
  function New-TestDir {
    $d = Join-Path ([IO.Path]::GetTempPath()) ('ut-pester-' + [guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $d | Out-Null
    return (Resolve-Path $d).Path
  }
}

Describe 'install.ps1 functions' {
  It 'loads the installer functions without running the installer' {
    Get-Command Invoke-UserTasksInstall -CommandType Function | Should -Not -BeNullOrEmpty
    Get-Command Test-UtDocker -CommandType Function | Should -Not -BeNullOrEmpty
    $ReleasePublicKey | Should -Match 'BEGIN PUBLIC KEY'
  }
}

Describe 'Test-UtDocker' {
  It 'says how to install Docker when docker.exe is missing, even with the docker function defined' {
    # The installer defines a `docker` function; Get-Command docker alone would find it.
    function docker { 'not the program' }
    $old = $env:PATH
    $empty = New-TestDir
    $env:PATH = $empty
    try {
      { Test-UtDocker 6> $null } | Should -Throw -ExpectedMessage 'Docker is required'
    } finally { $env:PATH = $old; Remove-Item -Recurse -Force $empty }
  }
}

Describe 'Compare-UtVersion' {
  It 'compares <a> and <b> as <want>' -TestCases @(
    @{ a = '0.1.0'; b = '0.1.0'; want = 0 }, @{ a = '0.2.0'; b = '0.1.9'; want = 1 }, @{ a = '0.1.10'; b = '0.1.9'; want = 1 },
    @{ a = '1.0.0'; b = '1.0.0-rc.1'; want = 1 }, @{ a = '1.0.0-rc.1'; b = '1.0.0'; want = -1 }, @{ a = '0.9.9'; b = '1.0.0'; want = -1 },
    @{ a = '0.4.7'; b = '0.4.5'; want = 1 }, @{ a = '1.0.0'; b = '0.4.7'; want = 1 }, @{ a = '0.4.7'; b = '1.0.0'; want = -1 },
    @{ a = '1.0.0'; b = '0.4.10'; want = 1 }, @{ a = '1.0.1'; b = '1.0.0'; want = 1 }
  ) {
    param($a, $b, $want)
    Compare-UtVersion $a $b | Should -Be $want
  }
}

Describe 'install state' {
  BeforeEach { $script:T = New-TestDir; $script:S = Join-Path $script:T 'state.env' }
  AfterEach { Remove-Item -Recurse -Force $script:T -ErrorAction SilentlyContinue }
  It 'reads the installed version, CRLF or LF' {
    [IO.File]::WriteAllText($script:S, "# state`r`nUSERTASKS_VERSION=0.4.5`r`nUSERTASKS_EDITION=enterprise`r`n")
    Get-UtStateValue $script:S 'USERTASKS_VERSION' | Should -Be '0.4.5'
    [IO.File]::WriteAllText($script:S, "USERTASKS_VERSION=0.4.4`nUSERTASKS_VERSION=0.4.6`n")
    Get-UtStateValue $script:S 'USERTASKS_VERSION' | Should -Be '0.4.6'
    Get-UtStateValue (Join-Path $script:T 'none') 'USERTASKS_VERSION' | Should -Be ''
  }
  It 'picks the edition an upgrade looks up' {
    [IO.File]::WriteAllText($script:S, "USERTASKS_VERSION=0.4.5`nUSERTASKS_EDITION=enterprise`n")
    Get-UtInstalledEdition '' $script:S | Should -Be 'enterprise'
    Get-UtInstalledEdition 'core' $script:S | Should -Be ''
    Get-UtInstalledEdition 'sharepoint' $script:S | Should -Be 'sharepoint'
    [IO.File]::WriteAllText($script:S, "USERTASKS_VERSION=0.4.5`n")
    Get-UtInstalledEdition '' $script:S | Should -Be ''
  }
  It 'cannot look up the latest release offline: empty, no error' {
    Get-UtLatestVersion 'http://127.0.0.1:9/releases' 'http://127.0.0.1:9/api' '' | Should -Be ''
  }
}

Describe 'tar' {
  It 'Windows: uses System32\tar.exe (bsdtar), not a GNU tar on PATH' {
    if ($env:OS -ne 'Windows_NT') { Set-ItResult -Skipped -Because 'Windows only'; return }
    Get-UtTarExe | Should -Be (Join-Path $env:SystemRoot 'System32\tar.exe')
  }
}
