/**
 * The third-party images UserTasks runs next to its own (PostgreSQL, MinIO,
 * Valkey, Mailpit, …), pinned by digest: deploy/images.lock.json is the one
 * list. docker-compose.yml, deploy/compose/*.yml, the Helm chart's values,
 * the air-gapped bundle (scripts/bundle.ts), the `usertasks` wrappers and the
 * release manifest all name these exact `name:tag@sha256:<index digest>`
 * references (__tests__/supply-chain-pins.test.ts checks every one).
 *
 * For each image the lock also keeps, per platform, the image manifest digest
 * and the config digest: what `docker image inspect --format '{{.Id}}'`
 * reports after `docker load` (the config digest on Docker's classic image
 * store, the index or manifest digest on the containerd store). The offline
 * bundles check every loaded image against them.
 *
 *   npx tsx scripts/image-pins.ts update [name…]   re-resolve the digests of the tags in the lock
 *                                                  (read-only registry calls: docker buildx imagetools)
 *   npx tsx scripts/image-pins.ts check            the lock matches the registries (network)
 *
 * To move an image to a new tag: change its `ref` in deploy/images.lock.json to
 * the new tag (digest left out), run `update <name>`, then copy the new
 * reference into the files the test names.
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(__dirname, '..')
export const IMAGE_LOCK_FILE = path.join(ROOT, 'deploy/images.lock.json')

export const PLATFORMS = ['linux/amd64', 'linux/arm64'] as const
export type Platform = (typeof PLATFORMS)[number]

const DIGEST = '[0-9a-f]{64}'
/** `name[:tag]@sha256:<64 hex>`: a reference pinned by digest. */
export const PINNED_REF_RE = new RegExp(`^([a-z0-9][a-z0-9._/-]*(?::[0-9]+)?(?:/[a-z0-9._-]+)*)(?::([A-Za-z0-9._-]+))?@(sha256:${DIGEST})$`)
const DIGEST_RE = new RegExp(`^sha256:${DIGEST}$`)

export interface PlatformDigests { manifest: string; config: string }
export interface LockedImage {
  /** name:tag@sha256:<multi-arch index digest>. */
  ref: string
  /** The Compose variable that overrides it (docker-compose.yml), if any. */
  env?: string
  /** What it is for (documentation only). */
  use: string
  platforms: Record<Platform, PlatformDigests>
}
export interface ImageLock { images: Record<string, LockedImage> }

export function readImageLock(file = IMAGE_LOCK_FILE): ImageLock {
  const lock = JSON.parse(readFileSync(file, 'utf8')) as ImageLock & { $comment?: string }
  for (const [name, img] of Object.entries(lock.images)) assertLocked(name, img)
  return lock
}

export function assertLocked(name: string, img: LockedImage): void {
  if (!PINNED_REF_RE.test(img.ref)) throw new Error(`${name}: ${img.ref} is not pinned by digest (name:tag@sha256:…)`)
  if (img.env !== undefined && !/^[A-Z][A-Z0-9_]*_IMAGE$/.test(img.env)) throw new Error(`${name}: bad env name ${img.env}`)
  for (const p of PLATFORMS) {
    const d = img.platforms?.[p]
    if (!d || !DIGEST_RE.test(d.manifest) || !DIGEST_RE.test(d.config)) throw new Error(`${name}: no ${p} digests`)
  }
}

/** postgres:16-alpine@sha256:… → postgres:16-alpine (what a saved, then loaded image is tagged). */
export function tagOf(ref: string): string {
  const m = PINNED_REF_RE.exec(ref)
  if (!m) throw new Error(`not a pinned reference: ${ref}`)
  return m[2] ? `${m[1]}:${m[2]}` : `${m[1]}:latest`
}

export function digestOf(ref: string): string {
  const m = PINNED_REF_RE.exec(ref)
  if (!m) throw new Error(`not a pinned reference: ${ref}`)
  return m[3]
}

/** Every digest an image may carry after `docker load` on <platform>: index, platform manifest, config. */
export function allowedDigests(img: LockedImage, platform: Platform): string[] {
  const d = img.platforms[platform]
  return [...new Set([digestOf(img.ref), d.manifest, d.config])]
}

export function lockedRef(name: string, lock = readImageLock()): string {
  const img = lock.images[name]
  if (!img) throw new Error(`no ${name} in deploy/images.lock.json`)
  return img.ref
}

// ── docker-compose.yml image lines ───────────────────────────────────────────

export interface ComposeImage { service: string; env?: string; ref: string; raw: string }

/**
 * The `image:` lines of a Compose file: `image: <ref>` or `image: ${VAR:-<ref>}`
 * (the app image, ${USERTASKS_IMAGE:-…}, is left out: it is pinned by the release manifest).
 */
export function composeImages(text: string): ComposeImage[] {
  const out: ComposeImage[] = []
  let service = ''
  for (const line of text.split('\n')) {
    const svc = /^ {2}([a-z0-9_-]+):\s*$/.exec(line)
    if (svc) service = svc[1]
    const m = /^\s+image:\s*(\S+)\s*$/.exec(line)
    if (!m) continue
    const raw = m[1]
    const v = /^\$\{([A-Z0-9_]+):-([^}]+)\}$/.exec(raw)
    if (v?.[1] === 'USERTASKS_IMAGE') continue
    out.push(v ? { service, env: v[1], ref: v[2], raw } : { service, ref: raw, raw })
  }
  return out
}

/**
 * The release manifest's `dependencyImages`: one line per Compose image,
 * `<ENV>=<ref> linux/amd64=<manifest>,<config> linux/arm64=<manifest>,<config>`,
 * so the sh wrapper can read it without a JSON parser. Every image in
 * docker-compose.yml must be pinned and locked (else the release is refused).
 */
export function dependencyImageLines(composeText: string, lock = readImageLock()): string[] {
  const byRef = new Map(Object.values(lock.images).map((i) => [i.ref, i]))
  const lines = new Set<string>()
  for (const c of composeImages(composeText)) {
    const img = byRef.get(c.ref)
    if (!img) throw new Error(`docker-compose.yml: ${c.service} runs ${c.ref}, which is not a pinned image of deploy/images.lock.json`)
    if (!c.env) throw new Error(`docker-compose.yml: ${c.service} has no \${…_IMAGE:-…} override (the offline bundles need one)`)
    if (img.env !== c.env) throw new Error(`docker-compose.yml: ${c.service} uses ${c.env}, the lock says ${img.env ?? 'none'}`)
    lines.add(`${c.env}=${img.ref} ${PLATFORMS.map((p) => `${p}=${img.platforms[p].manifest},${img.platforms[p].config}`).join(' ')}`)
  }
  return [...lines]
}

// ── update / check (network, read-only) ─────────────────────────────────────

function imagetoolsRaw(ref: string): any {
  const r = spawnSync('docker', ['buildx', 'imagetools', 'inspect', '--raw', ref], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`docker buildx imagetools inspect ${ref}: ${r.stderr.trim()}`)
  return JSON.parse(r.stdout)
}

function resolve(tagRef: string): { ref: string; platforms: Record<Platform, PlatformDigests> } {
  const inspect = spawnSync('docker', ['buildx', 'imagetools', 'inspect', tagRef, '--format', '{{json .Manifest}}'], { encoding: 'utf8' })
  if (inspect.status !== 0) throw new Error(`docker buildx imagetools inspect ${tagRef}: ${inspect.stderr.trim()}`)
  const index = JSON.parse(inspect.stdout).digest as string
  const name = tagRef.replace(/:[A-Za-z0-9._-]+$/, '')
  const raw = imagetoolsRaw(`${name}@${index}`)
  if (!Array.isArray(raw.manifests)) throw new Error(`${tagRef} is not a multi-platform image`)
  const platforms = {} as Record<Platform, PlatformDigests>
  for (const p of PLATFORMS) {
    const [os, arch] = p.split('/')
    const entry = raw.manifests.find((m: any) => m.platform?.os === os && m.platform?.architecture === arch && (!m.platform.variant || m.platform.variant === 'v8'))
    if (!entry) throw new Error(`${tagRef} has no ${p} image`)
    platforms[p] = { manifest: entry.digest, config: imagetoolsRaw(`${name}@${entry.digest}`).config.digest }
  }
  return { ref: `${tagRef}@${index}`, platforms }
}

function main() {
  const [command, ...names] = process.argv.slice(2)
  if (command !== 'update' && command !== 'check') {
    console.log(readFileSync(__filename, 'utf8').split('*/')[0].replace(/^\/\*\*\n?/, '').replace(/^ \* ?/gm, ''))
    process.exit(command ? 2 : 0)
  }
  const text = readFileSync(IMAGE_LOCK_FILE, 'utf8')
  const lock = JSON.parse(text)
  let drift = 0
  for (const [name, img] of Object.entries(lock.images) as [string, LockedImage][]) {
    if (names.length && !names.includes(name)) continue
    const tagRef = img.ref.replace(/@sha256:[0-9a-f]{64}$/, '')
    const now = resolve(tagRef)
    const same = now.ref === img.ref && JSON.stringify(now.platforms) === JSON.stringify(img.platforms)
    console.log(`${same ? 'ok     ' : 'changed'}  ${name}  ${now.ref}`)
    if (!same) { drift++; lock.images[name] = { ...img, ref: now.ref, platforms: now.platforms } }
  }
  if (command === 'update') writeFileSync(IMAGE_LOCK_FILE, `${JSON.stringify(lock, null, 2)}\n`)
  else if (drift) { console.error(`${drift} image(s) moved: npx tsx scripts/image-pins.ts update`); process.exit(1) }
}

if (typeof require !== 'undefined' && require.main === module) main()
