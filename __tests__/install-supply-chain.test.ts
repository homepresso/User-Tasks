/**
 * Installer hardening (pen test round 2: INST-2, INST-9 … INST-13, INST-17):
 * HTTPS-only downloads, the unsigned latest/release.json checked against the
 * signed SHA256SUMS, build-from-source pinned to the signed commit, database
 * URLs kept off command lines, and the Windows scripts' file and folder ACLs.
 * The POSIX helpers run for real (sourced, with stand-ins for docker and git);
 * the PowerShell scripts are checked statically (CI parses them with pwsh).
 */
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'

const ROOT = path.resolve(__dirname, '..')
const INSTALL = path.join(ROOT, 'deploy/install')
const read = (f: string) => readFileSync(path.join(INSTALL, f), 'utf8')
const SCRATCH = mkdtempSync(path.join(ROOT, '__tests__', '.install-supply-chain-'))
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }))
const BIN = path.join(SCRATCH, 'bin')
const DIR = path.join(SCRATCH, 'inst')
mkdirSync(BIN, { recursive: true })
mkdirSync(DIR, { recursive: true })

// Stand-ins: docker records its arguments and environment; git "clones" a repo at $FAKE_HEAD.
writeFileSync(path.join(BIN, 'docker'), `#!/bin/sh
case "$1" in
  info) echo 99999999999 ;;
  *) printf '%s\\n' "$*" >> "$FAKE_LOG"; printf 'UT_DB_URL=%s\\n' "\${UT_DB_URL:-}" >> "$FAKE_LOG" ;;
esac
`)
writeFileSync(path.join(BIN, 'git'), `#!/bin/sh
case "$1" in
  clone) for a; do d=$a; done; mkdir -p "$d"; echo "clone $*" >> "$FAKE_LOG" ;;
  -C) echo "$FAKE_HEAD" ;;
esac
`)
chmodSync(path.join(BIN, 'docker'), 0o755)
chmodSync(path.join(BIN, 'git'), 0o755)
const LOG = path.join(SCRATCH, 'calls.log')

function wrapper(code: string, env: Record<string, string> = {}) {
  writeFileSync(LOG, '')
  return spawnSync('sh', ['-c', `USERTASKS_WRAPPER_NO_MAIN=1; . "${path.join(INSTALL, 'usertasks')}"; DIR="${DIR}"; ${code}`], {
    encoding: 'utf8',
    env: { PATH: `${BIN}:${process.env.PATH ?? ''}`, HOME: SCRATCH, NO_COLOR: '1', USERTASKS_NONINTERACTIVE: '1', FAKE_LOG: LOG, ...env } as unknown as NodeJS.ProcessEnv,
  })
}
// install.sh without its last lines (ut_colors; ut_install "$@"): its functions only.
const INSTALL_FNS = path.join(SCRATCH, 'install-fns.sh')
writeFileSync(INSTALL_FNS, read('install.sh').replace(/\nut_colors\nut_install "\$@"\n?$/, '\n'))
const installer = (code: string) => spawnSync('sh', ['-c', `. "${INSTALL_FNS}"; ${code}`], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: SCRATCH, NO_COLOR: '1' } as unknown as NodeJS.ProcessEnv })

describe('downloads are HTTPS only (INST-11)', () => {
  const allowed = ['https://github.com/homepresso/User-Tasks/releases', 'file:///srv/mirror', 'http://127.0.0.1:8080/r', 'http://localhost/r', 'http://localhost', 'http://[::1]:9000/r']
  const refused = ['http://github.com/homepresso/User-Tasks/releases', 'ftp://example.com/r', 'http://localhost.evil.example/r', 'http://127.0.0.1.evil.example/', 'http://localhost:80@evil.example/', 'github.com/r']

  it('the wrapper and install.sh refuse plain http (except this machine)', () => {
    for (const u of allowed) {
      expect(wrapper(`url_check "${u}" TEST && echo OK`).stdout, u).toContain('OK')
      expect(installer(`ut_url_check "${u}" TEST && echo OK`).stdout, u).toContain('OK')
    }
    for (const u of refused) {
      const w = wrapper(`url_check "${u}" TEST && echo OK`)
      expect(w.stdout, u).not.toContain('OK')
      expect(w.stderr, u).toContain('TEST must be https://')
      expect(installer(`ut_url_check "${u}" TEST && echo OK`).stdout, u).not.toContain('OK')
    }
  })

  it('curl is held to HTTPS with TLS 1.2+, redirects included', () => {
    expect(wrapper('curl_proto https://x.example/a').stdout.trim().split('\n')).toEqual(['--proto', '=https', '--proto-redir', '=https', '--tlsv1.2'])
    expect(installer('ut_curl_proto https://x.example/a').stdout).toContain('=https')
    for (const f of ['usertasks', 'install.sh']) {
      // Every download (curl … -o <file> "$1"); the local health checks (curl --max-time 5, 127.0.0.1) are not downloads.
      const downloads = read(f).split('\n').filter((l) => /\bcurl -f/.test(l) && !/^\s*#/.test(l) && !l.includes('--max-time 5') && !l.includes('install.sh |'))
      expect(downloads.length, f).toBeGreaterThan(0)
      for (const line of downloads) expect(line, `${f}: ${line.trim()}`).toMatch(/curl_proto/)
    }
  })

  it('the PowerShell scripts refuse plain http too', () => {
    const ps = read('usertasks.ps1'); const inst = read('install.ps1')
    for (const [text, fn] of [[ps, 'Assert-SafeUrl'], [inst, 'Assert-UtSafeUrl']] as const) {
      expect(text).toContain(`function ${fn}([string]$url, [string]$what)`)
      expect(text).toContain("'^http://(127\\.0\\.0\\.1|localhost|\\[::1\\])(:\\d+)?(/|$)'")
    }
    expect(inst).toContain("Assert-UtSafeUrl $releaseBase 'USERTASKS_RELEASE_BASE'")
    expect(inst).toContain("Assert-UtSafeUrl $editionApi 'USERTASKS_EDITION_API'")
    expect(ps).toContain("Assert-SafeUrl $rb 'USERTASKS_RELEASE_BASE'")
    expect(ps).toContain("Assert-SafeUrl $repo 'USERTASKS_SOURCE_REPO'")
    // In Request-Edition the check is outside the try (its catch would swallow it).
    const req = ps.slice(ps.indexOf('function Request-Edition'))
    expect(req.indexOf("Assert-SafeUrl $script:EditionApi")).toBeLessThan(req.indexOf('try {'))
  })
})

describe('latest/download/release.json must be the signed one (INST-17)', () => {
  const sums = path.join(SCRATCH, 'SHA256SUMS')
  const lj = path.join(DIR, 'releases', '.latest.json')
  const signed = '{\n  "version": "0.5.0"\n}\n'
  mkdirSync(path.dirname(lj), { recursive: true })
  writeFileSync(sums, `${createHash('sha256').update(signed).digest('hex')}  release.json\n${'a'.repeat(64)}  usertasks-0.5.0.tar.gz\n`)

  it('accepts the release.json listed in SHA256SUMS, refuses a changed one', () => {
    writeFileSync(lj, signed)
    const ok = wrapper(`latest_json_check "${sums}" 0.5.0 && echo PASSED`)
    expect(ok.stdout).toContain('latest release.json (signed in SHA256SUMS)')
    expect(ok.stdout).toContain('PASSED')
    writeFileSync(lj, '{\n  "version": "0.5.0", "image": "evil"\n}\n')
    const bad = wrapper(`latest_json_check "${sums}" 0.5.0 && echo PASSED`)
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain('is not the signed release.json of 0.5.0')
    // install.sh keeps and checks it the same way; both PowerShell scripts too.
    expect(read('install.sh')).toMatch(/\.latest\.json/)
    expect(read('install.ps1')).toContain('Test-UtLatestJson $Dir (Join-Path $dl \'SHA256SUMS\') $Version')
    expect(read('usertasks.ps1')).toContain("Test-LatestJson (Join-Path $dl 'SHA256SUMS') $v")
  })
})

describe('build from source = the signed commit (INST-10)', () => {
  const rel = path.join(DIR, 'releases', '0.5.0')
  const commit = 'c'.repeat(40)
  mkdirSync(rel, { recursive: true })

  it('refuses a release with no gitCommit, and a tag that moved', () => {
    writeFileSync(path.join(rel, 'manifest.json'), '{\n  "version": "0.5.0"\n}\n')
    const none = wrapper('build_image_from_source 0.5.0')
    expect(none.status).toBe(1)
    expect(none.stderr).toContain('names no source commit')
    writeFileSync(path.join(rel, 'manifest.json'), `{\n  "version": "0.5.0",\n  "gitCommit": "${commit}"\n}\n`)
    const moved = wrapper('build_image_from_source 0.5.0', { FAKE_HEAD: 'd'.repeat(40) })
    expect(moved.status).toBe(1)
    expect(moved.stderr).toContain(`but the signed release was built from ${commit}`)
    expect(readFileSync(LOG, 'utf8')).not.toMatch(/^build /m)
    const same = wrapper('build_image_from_source 0.5.0 && echo "BUILT=$BUILT_IMAGE"', { FAKE_HEAD: commit })
    expect(same.stdout).toContain('BUILT=')
    expect(readFileSync(LOG, 'utf8')).toMatch(/^build /m)
    const http = wrapper('build_image_from_source 0.5.0', { FAKE_HEAD: commit, USERTASKS_SOURCE_REPO: 'http://git.example/ut.git' })
    expect(http.stderr).toContain('USERTASKS_SOURCE_REPO must be https://')
    // The PowerShell wrapper does the same.
    const ps = read('usertasks.ps1')
    expect(ps).toContain('gitCommit')
    expect(ps).toContain('but the signed release was built from')
  })
})

describe('secrets stay off command lines (INST-9)', () => {
  it('pg_dump / pg_restore get the database URL through the environment', () => {
    const url = 'postgresql://ut:S3cret@db.example:5432/ut'
    const r = wrapper(`db_url() { printf '%s' '${url}'; }; PROJECT=ut; pg_client pg_dump -Fc`)
    expect(r.status, r.stderr).toBe(0)
    const log = readFileSync(LOG, 'utf8')
    const args = log.split('\n').find((l) => l.startsWith('run '))!
    expect(args).not.toContain('S3cret')
    expect(args).toContain('-e UT_DB_URL')
    expect(log).toContain(`UT_DB_URL=${url}`)
    const ps = read('usertasks.ps1')
    expect(ps).not.toMatch(/pg_(dump|restore)[^\n]*\(Get-DbUrl\)/)
    expect(ps).toContain("-e UT_DB_URL")
  })
})

describe('Windows: the .env, backups and the install folder keep a private ACL (INST-2)', () => {
  const ps = read('usertasks.ps1')
  const inst = read('install.ps1')
  const fn = (text: string, name: string) => { const i = text.indexOf(`function ${name}`); return text.slice(i, text.indexOf('\n}\n', i)) }

  it('Set-EnvValue protects the new file before and after it replaces .env (never Move-Item over it)', () => {
    const body = fn(ps, 'Set-EnvValue')
    expect(body).toContain('Protect-File $tmp')
    expect(body).toContain('[IO.File]::Replace($tmp, $file, [NullString]::Value)')
    expect(body.lastIndexOf('Protect-File $file')).toBeGreaterThan(body.indexOf('[IO.File]::Replace'))
  })

  it('grants by SID (any language), and backups of .env are protected', () => {
    expect(fn(ps, 'Get-UserPrincipal')).toContain('WindowsIdentity]::GetCurrent().User.Value')
    expect(fn(ps, 'Protect-File')).toContain('$(Get-UserPrincipal):(R,W)')
    const dir = fn(ps, 'Protect-Dir')
    for (const p of ['/inheritance:r', '(OI)(CI)F', "'*S-1-5-18:(OI)(CI)F'", "'*S-1-5-32-544:(OI)(CI)F'"]) expect(dir).toContain(p)
    expect(fn(ps, 'Invoke-BackupTo')).toContain('Protect-Dir $dir')
    expect(ps).toContain('Copy-Item $script:EnvFile $bk; Protect-File $bk')
    expect(ps).toContain('Copy-Item $script:EnvFile $prev; Protect-File $prev')
  })

  it('install.ps1 sets an explicit ACL on the install folder: the user, SYSTEM and Administrators', () => {
    const dir = fn(inst, 'Protect-UtDir')
    for (const p of ['/inheritance:r', '/grant:r', '"${me}:(OI)(CI)F"', "'*S-1-5-18:(OI)(CI)F'", "'*S-1-5-32-544:(OI)(CI)F'", 'GetCurrent().User.Value']) expect(dir).toContain(p)
    // Both install paths (normal, and -BundleDownload -From) protect the folder right after making it.
    expect(inst.match(/\$Dir = \(Resolve-Path \$Dir\)\.Path\n\s+Protect-UtDir \$Dir/g)).toHaveLength(2)
  })

  it('both scripts stay ASCII (Windows PowerShell 5.1 reads them as ANSI)', () => {
    for (const f of ['install.ps1', 'usertasks.ps1']) expect(/[^\x00-\x7f]/.test(read(f)), f).toBe(false)
  })
})
