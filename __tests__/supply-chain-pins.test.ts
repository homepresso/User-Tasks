/**
 * Supply chain (pen test round 2: INST-1, INST-3, INST-4, INST-12, INST-15):
 * every third-party image is pinned by digest from one lock file, every
 * GitHub Action is pinned to a commit, the release signing key is used only
 * by a dependency-free job, and secret-holding jobs run no npm lifecycle
 * scripts. Static checks over the repository's own files.
 */
import { createPublicKey } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { DEPENDENCY_IMAGES, SYFT_IMAGE } from '@/scripts/bundle'
import { PINNED_REF_RE, allowedDigests, composeImages, dependencyImageLines, lockedRef, readImageLock, tagOf } from '@/scripts/image-pins'
import { DEPENDENCY_LINE_RE, fingerprintOf } from '@/scripts/release-bundle-helpers'

/* eslint-disable @typescript-eslint/no-explicit-any -- parsed YAML */

const ROOT = path.resolve(__dirname, '..')
const read = (f: string) => readFileSync(path.join(ROOT, f), 'utf8')
const lock = readImageLock()
const lockRefs = new Set(Object.values(lock.images).map((i) => i.ref))
const COMPOSE_FILES = ['docker-compose.yml', ...readdirSync(path.join(ROOT, 'deploy/compose')).filter((f) => f.endsWith('.yml')).map((f) => `deploy/compose/${f}`)]
const WORKFLOWS = readdirSync(path.join(ROOT, '.github/workflows')).filter((f) => f.endsWith('.yml')).map((f) => `.github/workflows/${f}`)

describe('image lock (deploy/images.lock.json)', () => {
  it('pins every image by digest, with digests for both platforms', () => {
    expect(Object.keys(lock.images).length).toBeGreaterThan(5)
    for (const [name, img] of Object.entries(lock.images)) {
      expect(img.ref, name).toMatch(PINNED_REF_RE)
      for (const p of ['linux/amd64', 'linux/arm64'] as const) expect(allowedDigests(img, p)).toHaveLength(3)
    }
    expect(tagOf('postgres:16-alpine@sha256:' + 'a'.repeat(64))).toBe('postgres:16-alpine')
    expect(() => lockedRef('no-such-image')).toThrow()
  })

  it('every Compose image is a locked reference behind its *_IMAGE override (INST-4)', () => {
    for (const f of COMPOSE_FILES) {
      const text = read(f)
      for (const line of text.split('\n').filter((l) => /^\s+image:/.test(l))) {
        if (line.includes('USERTASKS_IMAGE')) continue
        const m = /^\s+image:\s*\$\{([A-Z][A-Z0-9_]*_IMAGE):-([^}]+)\}\s*$/.exec(line)
        expect(m, `${f}: ${line.trim()} must be \${X_IMAGE:-name:tag@sha256:…}`).not.toBeNull()
        expect(lockRefs.has(m![2]), `${f}: ${m![2]} is not in deploy/images.lock.json`).toBe(true)
        const entry = Object.values(lock.images).find((i) => i.ref === m![2])!
        expect(entry.env, `${f}: ${m![2]}`).toBe(m![1])
      }
    }
    // The release manifest lines come from docker-compose.yml and match what the installers parse.
    const lines = dependencyImageLines(read('docker-compose.yml'), lock)
    expect(lines.length).toBeGreaterThanOrEqual(5)
    for (const l of lines) expect(l).toMatch(DEPENDENCY_LINE_RE)
    expect(composeImages(read('docker-compose.yml')).every((i) => lockRefs.has(i.ref))).toBe(true)
  })

  it('the Helm chart, the bundle and the wrappers use the locked references', () => {
    const values = parse(read('deploy/helm/usertasks/values.yaml')) as any
    expect(values.postgresql.image).toBe(lockedRef('postgres'))
    expect(values.minio.image).toBe(lockedRef('minio'))
    expect(values.valkey.image).toBe(lockedRef('valkey'))
    expect(values.mailpit.image).toBe(lockedRef('mailpit'))
    for (const ref of [...Object.values(DEPENDENCY_IMAGES), SYFT_IMAGE]) expect(lockRefs.has(ref), ref).toBe(true)
    const pg = lockedRef('pg-client')
    expect(read('deploy/install/usertasks')).toContain(`PG_CLIENT_IMAGE="${pg}"`)
    expect(read('deploy/install/usertasks.ps1')).toContain(`$script:PgClientImage = '${pg}'`)
    // Nothing still names an unpinned postgres:17-alpine for pg_dump.
    expect(read('deploy/install/usertasks')).not.toMatch(/postgres:17-alpine(?!@sha256)/)
  })

  it('pins the Dockerfile base images by digest; the gateway runs an LTS Node (INST-12)', () => {
    const froms = (f: string) => read(f).split('\n').filter((l) => /^FROM /i.test(l))
    const app = froms('Dockerfile')
    expect(app.length).toBeGreaterThan(0)
    for (const l of app) expect(l, l).toMatch(/^FROM \S+:\S+@sha256:[0-9a-f]{64}( AS \S+)?$/i)
    for (const l of app) expect(l).toContain(lockedRef('node'))
    const gw = froms('packages/gateway/Dockerfile')
    expect(gw.length).toBeGreaterThan(0)
    for (const l of gw) {
      expect(l).toMatch(/@sha256:[0-9a-f]{64}/)
      expect(l).toMatch(/node:(22|24)-alpine/)
    }
  })

  it('keeps secrets and build junk out of the Docker build context (INST-15)', () => {
    const ignore = read('.dockerignore').split('\n').map((l) => l.trim())
    for (const p of ['.env*', '*.pem', '*.key', '*.licence', '*.p12', '*.pfx', '*.dump', 'dist', '.github']) expect(ignore, p).toContain(p)
    // …but the public keys and the CA bundle the image needs stay in.
    expect(ignore).toContain('!deploy/install/release-key.pub.pem')
    expect(ignore).toContain('!deploy/aws/rds-global-bundle.pem')
  })
})

describe('GitHub Actions (INST-1, INST-3)', () => {
  const docs = Object.fromEntries(WORKFLOWS.map((f) => [f, parse(read(f)) as any]))
  const jobs = Object.entries(docs).flatMap(([f, d]) => Object.entries(d.jobs ?? {}).map(([name, j]) => ({ f, name, j: j as any })))

  it('pins every action to a commit SHA, with the version in a comment', () => {
    for (const f of WORKFLOWS) {
      for (const line of read(f).split('\n')) {
        const m = /^\s*-?\s*uses:\s*(\S+)(.*)$/.exec(line)
        if (!m || m[1].startsWith('./')) continue
        expect(m[1], `${f}: ${line.trim()}`).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/)
        expect(m[2], `${f}: ${line.trim()} needs a "# vX.Y.Z" comment`).toMatch(/^\s+# v\d+(\.\d+){0,2}\b/)
      }
    }
  })

  it('Dependabot keeps the actions and the Docker base images up to date', () => {
    const d = parse(read('.github/dependabot.yml')) as any
    const eco = d.updates.map((u: any) => u['package-ecosystem'])
    expect(eco).toContain('github-actions')
    expect(eco).toContain('docker')
  })

  it('jobs that hold a secret or a write token run npm ci without lifecycle scripts', () => {
    for (const { f, name, j } of jobs) {
      const body = JSON.stringify(j)
      const secret = [...body.matchAll(/secrets\.([A-Z_]+)/g)].some((m) => m[1] !== 'GITHUB_TOKEN')
      const perms = j.permissions && typeof j.permissions === 'object' ? Object.values(j.permissions) : []
      const writes = perms.includes('write')
      if (!secret && !writes) continue
      for (const s of j.steps ?? []) {
        if (typeof s.run === 'string' && /\bnpm ci\b/.test(s.run)) expect(s.run, `${f} ${name}`).toMatch(/npm ci --ignore-scripts/)
      }
    }
  })

  it('never expands a secret inside a run: script (it goes in through env:)', () => {
    for (const { f, name, j } of jobs) {
      for (const s of j.steps ?? []) if (typeof s.run === 'string') expect(s.run, `${f} ${name}`).not.toMatch(/\$\{\{\s*secrets\./)
    }
  })

  it('signs releases in a separate job with no checkout, no npm and no token permissions', () => {
    const rs = docs['.github/workflows/release-server.yml']
    const sign = rs.jobs['installer-sign']
    expect(sign.environment).toBe('release-signing')
    expect(sign.permissions).toEqual({})
    expect(sign.needs).toEqual(['image', 'installer'])
    const uses = (sign.steps as any[]).map((s) => String(s.uses ?? '')).filter(Boolean)
    expect(uses.every((u) => /^actions\/(download|upload)-artifact@/.test(u))).toBe(true)
    const runs = (sign.steps as any[]).map((s) => String(s.run ?? '')).join('\n')
    expect(runs).not.toMatch(/\b(npm|npx|node|tsx)\b/)
    expect(runs).toMatch(/openssl pkeyutl -sign -inkey \S+ -rawin/)
    expect(runs).toMatch(/imageDigest/)
    // The only job, anywhere, that sees the signing key.
    const holders = jobs.filter(({ j }) => JSON.stringify(j).includes('secrets.RELEASE_SIGNING_KEY')).map(({ f, name }) => `${f}#${name}`)
    expect(holders).toEqual(['.github/workflows/release-server.yml#installer-sign'])
    // The build job makes the files unsigned and has read-only permissions.
    expect(rs.jobs.installer.permissions).toEqual({ contents: 'read' })
    expect(JSON.stringify(rs.jobs.installer.steps)).toContain('--unsigned')
    expect(rs.jobs['installer-publish'].needs).toContain('installer-sign')
  })
})

describe('the published release key (INST-6)', () => {
  it('docs/setup-air-gapped.md shows the fingerprint and key of deploy/install/release-key.pub.pem', () => {
    const pem = read('deploy/install/release-key.pub.pem')
    const key = createPublicKey(pem)
    const b64 = pem.split('\n').filter((l) => l && !l.startsWith('-----')).join('')
    const doc = read('docs/setup-air-gapped.md')
    expect(doc).toContain(`| Fingerprint | \`${fingerprintOf(key)}\` |`)
    expect(doc).toContain(`| Public key (SPKI, base64) | \`${b64}\` |`)
    expect(read('deploy/bundle/README.md')).toContain(fingerprintOf(key))
  })
})
