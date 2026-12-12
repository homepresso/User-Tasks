/**
 * Windows installer hardening (deploy/install/install.ps1, usertasks.ps1,
 * usertasks.cmd and their sh twins). Static checks of the PowerShell (no
 * PowerShell here: the Pester tests in deploy/install/test run the functions on
 * a Windows runner, .github/workflows/installer-windows.yml) plus the sh parts.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const ROOT = path.resolve(__dirname, '..')
const INSTALL = path.join(ROOT, 'deploy/install')
const read = (name: string) => readFileSync(path.join(INSTALL, name), 'utf8')
const SCRATCH = mkdtempSync(path.join(ROOT, '__tests__', '.install-win-'))
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }))

/** The text of a PowerShell function, from its `function` line to the closing brace at column 0. */
function fn(src: string, name: string) {
  const at = src.search(new RegExp(`^\\s*function ${name}\\b`, 'm'))
  expect(at, name).toBeGreaterThan(-1)
  const end = src.indexOf('\n}', at)
  return src.slice(at, end + 2)
}
/** Code only: comment lines and string contents blanked. */
const code = (src: string) => src.split('\n').filter((l) => !l.trimStart().startsWith('#')).map((l) => l.replace(/'[^']*'|"[^"]*"/g, "''")).join('\n')

function sh(script: string, env: Record<string, string> = {}) {
  return spawnSync('sh', ['-c', script], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: SCRATCH, NO_COLOR: '1', ...env } as unknown as NodeJS.ProcessEnv })
}

const PS_FILES = ['install.ps1', 'usertasks.ps1', 'test/win-e2e.ps1', 'test/usertasks.Tests.ps1', 'test/install.Tests.ps1']

describe('Windows PowerShell 5.1 reads the scripts as ANSI', () => {
  // A BOM-less UTF-8 file is read in the ANSI code page by 5.1: a multi-byte character
  // turns into several, and some of those bytes are "smart quotes" that end a string.
  it.each([...PS_FILES, 'usertasks.cmd'])('%s is pure ASCII', (name) => {
    const bytes = readFileSync(path.join(INSTALL, name))
    const bad = [...bytes.entries()].filter(([, b]) => b > 0x7f)
    expect(bad.length, `${name}: first non-ASCII byte at ${bad[0]?.[0]}`).toBe(0)
  })

  it.each(PS_FILES)('%s uses no PowerShell 7-only syntax', (name) => {
    const c = code(read(name))
    expect(c, name).not.toMatch(/\?\?|\s&&\s|\s\|\|\s/)
    expect(c, name).not.toMatch(/-AsHashtable|ForEach-Object -Parallel|\?\.|\$\w+ \? .+ : /)
  })
})

describe('install.ps1', () => {
  const src = read('install.ps1')

  it('finds docker.exe, not the docker function, before saying Docker is missing', () => {
    const body = fn(src, 'Test-UtDocker')
    expect(body).toMatch(/Get-Command docker -CommandType Application -ErrorAction SilentlyContinue/)
    // No Get-Command docker anywhere without -CommandType Application (the function always matches).
    for (const f of ['install.ps1', 'usertasks.ps1']) {
      for (const m of read(f).matchAll(/Get-Command docker\b[^\n|)]*/g)) expect(m[0], f).toMatch(/-CommandType Application/)
    }
  })

  it('upgrades an existing install with the NEW release\'s usertasks upgrade', () => {
    const main = fn(src, 'Invoke-UserTasksInstall')
    expect(main).toMatch(/\[switch\]\$Upgrade/)
    expect(main).toMatch(/USERTASKS_UPGRADE -eq '1'/)
    const fetch = main.indexOf('Get-UtRelease -Base')
    const up = main.indexOf("$a = @('upgrade', '-To', $Version)")
    const inst = main.indexOf("$a = @('install', '-Dir', $Dir, '-Version', $Version)")
    expect(fetch).toBeGreaterThan(0)
    expect(up).toBeGreaterThan(fetch) // only after the release is verified
    expect(inst).toBeGreaterThan(up)
    expect(main.slice(up - 200, up)).toMatch(/Compare-UtVersion \$Version \$installed\) -gt 0/)
    expect(main.slice(up, inst)).toMatch(/\$env:USERTASKS_DIR = \$Dir/)
    expect(main.slice(up, inst)).toMatch(/& \$shell -NoProfile -ExecutionPolicy Bypass -File \$wrapper @a/)
    expect(main).not.toMatch(/To move to .* run: usertasks upgrade/)
  })

  it('routes tar through a function that prefers System32\\tar.exe', () => {
    expect(fn(src, 'Get-UtTarExe')).toMatch(/System32\\tar\.exe/)
    const wrapperAt = src.search(/^\s*function tar \{/m)
    expect(wrapperAt).toBeGreaterThan(-1)
    const calls = [...code(src).matchAll(/&\s+tar\b/g)]
    expect(calls.length).toBeGreaterThan(0)
    for (const m of src.matchAll(/^(?!\s*#).*&\s+tar\b/gm)) expect(m.index ?? 0).toBeGreaterThan(wrapperAt)
  })

  it('checks signatures with Continue (openssl reports a failure on stderr)', () => {
    expect(fn(src, 'Test-UtSignature')).toMatch(/\$ErrorActionPreference = 'Continue'/)
  })
})

describe('usertasks.ps1', () => {
  const src = read('usertasks.ps1')

  it('forces TLS 1.2 for downloads on Windows PowerShell 5.1', () => {
    expect(src).toMatch(/\[Net\.ServicePointManager\]::SecurityProtocol = \[Net\.ServicePointManager\]::SecurityProtocol -bor \[Net\.SecurityProtocolType\]::Tls12/)
    expect(src.indexOf('Tls12')).toBeLessThan(src.indexOf('function Get-Release'))
  })

  it('routes every tar call through the tar function (System32\\tar.exe)', () => {
    expect(fn(src, 'Get-TarExe')).toMatch(/System32\\tar\.exe/)
    const wrapperAt = src.search(/^function tar \{/m)
    expect(wrapperAt).toBeGreaterThan(-1)
    const calls = [...src.matchAll(/^(?!\s*#).*?&\s+tar\b/gm)]
    expect(calls.length).toBeGreaterThanOrEqual(4)
    for (const m of calls) expect(m.index ?? 0).toBeGreaterThan(wrapperAt)
  })

  it('a dot-sourced wrapper runs no command (Pester), the same switch as the sh wrapper', () => {
    const main = src.slice(src.indexOf('# -- main'))
    expect(main).toMatch(/^if \(\$MyInvocation\.InvocationName -ne '\.' -and \$env:USERTASKS_WRAPPER_NO_MAIN -ne '1'\) \{$/m)
    expect(main.trimEnd().endsWith('}')).toBe(true)
    // Nothing runs at the top level after the guard opens.
    expect(main.slice(main.indexOf('if ($MyInvocation')).split('\n').slice(1, -2).every((l) => l === '' || l.startsWith('  '))).toBe(true)
  })

  it('writes an owner into the lock and detects a stale one', () => {
    const lock = fn(src, 'Enter-Lock')
    expect(lock).toMatch(/pid=\$PID`nstarted=/)
    expect(lock).toMatch(/Get-StaleLockReason/)
    expect(lock).toMatch(/USERTASKS_LOCK_TOKEN/)
    expect(lock).toMatch(/remove the folder \$l/)
    expect(fn(src, 'Get-StaleLockReason')).toMatch(/LockMaxHours/)
  })

  it('upgrade hands over to the downloaded release\'s wrapper before the licence check, backup and migrations', () => {
    const up = fn(src, 'Invoke-Upgrade')
    const handoff = up.indexOf('Invoke-UpgradeHandoff $to $rest')
    const fetch = up.indexOf("if ($bundleDir) { Get-Release $to (Join-Path $bundleDir 'release') } else { Get-Release $to }")
    expect(fetch).toBeGreaterThan(0)
    expect(handoff).toBeGreaterThan(fetch)
    for (const later of ['Request-Edition', 'Invoke-BackupTo', 'Invoke-Migrations', 'Start-Stack', 'Install-Wrapper']) {
      expect(up.indexOf(later), later).toBeGreaterThan(handoff)
    }
    const h = fn(src, 'Invoke-UpgradeHandoff')
    expect(h).toMatch(/if \(\$env:USERTASKS_UPGRADE_HANDOFF\) \{ return \}/)
    expect(h).toMatch(/\$env:USERTASKS_UPGRADE_HANDOFF = \$to/)
    expect(h).toMatch(/\$env:USERTASKS_DIR = \$script:Dir/)
    expect(h).toMatch(/\$env:USERTASKS_LOCK_TOKEN = \$script:LockToken/)
    expect(h).toMatch(/exit \$LASTEXITCODE/)
    // The confirmation is not asked twice.
    expect(up).toMatch(/if \(-not \$env:USERTASKS_UPGRADE_HANDOFF\) \{\s+Say "Upgrade \$what/)
  })

  it('checks Windows-reserved port ranges before installing', () => {
    expect(fn(src, 'Get-ExcludedPortRange')).toMatch(/netsh int ipv4 show excludedportrange protocol=tcp 2>\$null/)
    expect(fn(src, 'Get-ExcludedPortRange')).toMatch(/\$ErrorActionPreference = 'Continue'/)
    expect(fn(src, 'Get-FreePort')).toMatch(/Test-PortUnusable/)
    expect(fn(src, 'Invoke-Install')).toMatch(/Get-PortProblem \(\[int\]\$port\)/)
    expect(fn(src, 'Invoke-Install')).not.toMatch(/if \(Test-PortBusy/)
  })

  it('uninstall -Purge leaves the running usertasks.cmd to a helper in %TEMP%', () => {
    const u = fn(src, 'Invoke-Uninstall')
    expect(u).toMatch(/Remove-InstallFolder \$script:Dir/)
    expect(u).not.toMatch(/Remove-Item -Recurse -Force \$script:Dir/)
    const r = fn(src, 'Remove-InstallFolder')
    expect(r).toMatch(/\$env:TEMP/)
    expect(r).toMatch(/Wait-Process -Id \$WaitPid/)
    expect(r).toMatch(/ProcessName -eq 'cmd'/) // waits for the cmd.exe running usertasks.cmd
    expect(r).toMatch(/Start-Process/)
  })

  it('bin\\usertasks.cmd hands on the exit code and survives the rewrite of an upgrade', () => {
    const w = fn(src, 'Get-WrapperCmd')
    expect(w).toMatch(/"%~dp0usertasks\.ps1" %\*'/)
    expect(w).toMatch(/'exit \/b %errorlevel%'/)
    expect(w).not.toMatch(/& exit \/b/) // on one line it always exits 0 (seen on Windows 11)
    expect(fn(src, 'Install-Wrapper')).toMatch(/Get-WrapperCmd \(\$PSVersionTable\.PSEdition -eq 'Core'\)/)
    const cmd = read('usertasks.cmd')
    expect(cmd).toMatch(/^@echo off\r\ngoto run\r\nrem -+\r\nexit \/b %errorlevel%\r\n:run\r\npowershell\.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0usertasks\.ps1" %\*\r\nexit \/b %errorlevel%\r\n$/)
    // An upgrade started from the older two-line file rewrites it while cmd waits; cmd reads
    // on from that file's length, which must land on "exit /b %errorlevel%" ("goto :eof" exits 0).
    const legacy = '@echo off\r\npowershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0usertasks.ps1" %*\r\n'
    expect(src).toContain('$script:LegacyWrapperCmd = "@echo off`r`npowershell -NoProfile -ExecutionPolicy Bypass -File `"%~dp0usertasks.ps1`" %*`r`n"')
    expect(cmd.slice(legacy.length).startsWith('exit /b %errorlevel%\r\n')).toBe(true)
  })

  it('profile command output: ErrorRecords from 2>&1 become plain lines', () => {
    expect(fn(src, 'Invoke-ProfileCli')).toMatch(/ConvertTo-PlainText \$out/)
    expect(fn(src, 'ConvertTo-PlainText')).toMatch(/-is \[Management\.Automation\.ErrorRecord\]/)
    // Every 2>&1 capture of a native program is converted.
    for (const m of code(src).matchAll(/^.*2>&1.*$/gm)) expect(m[0]).toMatch(/\$out = & docker @a 2>&1/)
  })

  it('passes no double quotes or backslashes inside sh -c scripts (5.1 does not escape them for docker.exe)', () => {
    const scripts = [...src.matchAll(/'sh', '-c', '((?:[^']|'')*)'/g)].map((m) => m[1])
    const restore = src.match(/\$restoreSh = '((?:[^']|'')*)'/)?.[1]
    expect(restore).toBeTruthy()
    for (const sc of [...scripts, restore ?? '']) expect(sc, sc).not.toMatch(/["\\]/)
    expect(scripts.length).toBeGreaterThanOrEqual(1)
    expect(fn(src, 'Invoke-Restore')).toMatch(/Fail-Restore 'database restore failed'/)
    expect(fn(src, 'Fail-Restore')).toMatch(/Start-Stack/)
  })

  it('checks signatures with Continue (openssl reports a failure on stderr)', () => {
    expect(fn(src, 'Test-Signature')).toMatch(/\$ErrorActionPreference = 'Continue'/)
  })
})

describe('sh twins', () => {
  it('install.sh --upgrade / a newer --version run the new release\'s usertasks upgrade', () => {
    const s = read('install.sh')
    expect(s).toMatch(/--upgrade\) USERTASKS_UPGRADE=1; shift ;;/)
    const up = s.indexOf('set -- upgrade --to "$V"')
    expect(up).toBeGreaterThan(s.indexOf('ut_fetch "$V"'))
    expect(up).toBeLessThan(s.indexOf('set -- install --dir "$DIR" --version "$V"'))
    expect(s.slice(up, up + 600)).toMatch(/USERTASKS_DIR="\$DIR" sh "\$DIR\/releases\/\$V\/usertasks" "\$@"/)
  })

  it('install.sh compares versions like the releases are numbered', () => {
    const def = read('install.sh').match(/^ut_version_gt\(\) \{[\s\S]*?^\}/m)?.[0]
    expect(def).toBeTruthy()
    const cases: Array<[string, string, boolean]> = [
      ['0.4.7', '0.4.6', true], ['0.4.6', '0.4.6', false], ['0.4.10', '0.4.9', true], ['1.0.0', '1.0.0-rc.1', true],
      ['1.0.0-rc.1', '1.0.0', false], ['0.3.9', '0.4.0', false], ['1.0.0-rc.2', '1.0.0-rc.1', true],
      ['1.0.0', '0.4.7', true], ['0.4.7', '1.0.0', false], ['1.0.0', '0.4.10', true], ['1.0.0', '1.0.0', false], ['1.0.1', '1.0.0', true],
    ]
    for (const [a, b, want] of cases) {
      const r = sh(`${def}\nut_version_gt ${a} ${b} && echo y || echo n`)
      expect(r.stdout.trim(), `${a} > ${b}`).toBe(want ? 'y' : 'n')
    }
  })

  it('the sh wrapper clears a stale lock and refuses a live one', () => {
    const dir = path.join(SCRATCH, 'lock')
    const w = (c: string) => sh(`USERTASKS_WRAPPER_NO_MAIN=1; . "${path.join(INSTALL, 'usertasks')}"; DIR="${dir}"; ${c}`)
    // A process that has exited: its pid is free.
    const stale = w(`mkdir -p "$DIR/.lock"; sleep 0 & p=$!; wait $p; printf 'pid=%s\\n' "$p" > "$DIR/.lock/owner"; lock; sed -n 's/^pid=//p' "$DIR/.lock/owner"; echo "self=$$"`)
    expect(stale.stderr).toMatch(/removing a stale lock .*no longer running/)
    const lines = stale.stdout.trim().split('\n')
    expect(lines[0]).toBe(lines[1].replace('self=', ''))
    expect(existsSync(path.join(dir, '.lock'))).toBe(false) // removed on exit
    const live = w(`mkdir -p "$DIR/.lock"; printf 'pid=%s\\n' "$$" > "$DIR/.lock/owner"; lock; echo got-it`)
    expect(live.status).toBe(1)
    expect(live.stderr).toMatch(/another usertasks command is running \(process \d+\)/)
    expect(live.stdout).not.toMatch(/got-it/)
  })
})

describe('release notes and tooling', () => {
  it('tells Windows PowerShell 5.1 installs on 0.4.5 or earlier to upgrade with the one-line installer', () => {
    const notes = read('RELEASE_NOTES.template.md')
    expect(notes).toMatch(/install\.ps1\)\)\) -Upgrade -Version \{\{version\}\}/)
    expect(notes).toMatch(/On Windows PowerShell 5\.1, upgrade from 0\.4\.5 or earlier this way/)
  })

  it('win-e2e.ps1 covers the flow of install-e2e.sh and writes a report', () => {
    const e = read('test/win-e2e.ps1')
    for (const p of ['FromVersion', 'ToVersion', 'Dir', 'Port', 'Shell', 'Only', 'Report']) expect(e, p).toMatch(new RegExp(`\\[(string|int|string\\[\\])\\]\\$${p}\\b`))
    for (const step of ['install', 'rerun', 'commands', 'backup', 'upgrade', 'config', 'uninstall', 'reinstall', 'purge']) expect(e, step).toMatch(new RegExp(`'${step}'`))
    expect(e).toMatch(/Rolled back/)
    expect(e).toMatch(/PASS/)
  })

  it('a Windows CI job parses the scripts in both shells and runs the Pester tests', () => {
    const wf = readFileSync(path.join(ROOT, '.github/workflows/installer-windows.yml'), 'utf8')
    expect(wf).toMatch(/runs-on: windows-latest/)
    expect(wf).toMatch(/shell: powershell/)
    expect(wf).toMatch(/shell: pwsh/)
    expect(wf).toMatch(/Invoke-Pester/)
    expect(wf).toMatch(/deploy\/install\/test/)
  })
})

// Found on a fresh Windows 11 VM (no OpenSSL / Node): the Docker fallback hit the desktop
// credential helper outside a desktop sign-in and the installer then reported the release
// as "not signed". The check now pulls with a private Docker config (no credential store,
// same engine) and a Docker failure is reported as "could not check", never as a bad signature.
describe('signature check fallback through Docker', () => {
  for (const [file, name] of [['install.ps1', 'Test-UtSignature'], ['usertasks.ps1', 'Test-Signature']] as const) {
    it(`${file}: private DOCKER_CONFIG, same engine, Docker errors are not "not signed"`, () => {
      const body = fn(read(file), name)
      expect(body).toMatch(/\$env:DOCKER_CONFIG = \$cfg/)
      expect(body).toMatch(/docker context inspect --format '\{\{\.Endpoints\.docker\.Host\}\}'/)
      expect(body).toMatch(/\$env:DOCKER_CONFIG = \$prevCfg; \$env:DOCKER_HOST = \$prevHost/)
      expect(body).toMatch(/\$LASTEXITCODE -ne 0 -and \$LASTEXITCODE -ne 1\) \{ throw "could not check the release signature/)
    })
  }
})
