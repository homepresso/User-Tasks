/**
 * scripts/standalone-externals.mjs: the esbuild plugin for worker.cjs /
 * admin.cjs next to the Next.js standalone server (Docker image).
 *
 * Regression (v0.4.3 release gates, profiles gcp / azure): fast-xml-parser
 * 5.12's ESM build imports xml-naming, an ESM-only package whose exports
 * have no "require" condition. The plugin decided externals with
 * require.resolve(), which fails for it, so it left `xml-naming` external and
 * the CommonJS bundle's require() failed at runtime with
 * 'No "exports" main defined in …/xml-naming/package.json' — even though the
 * standalone node_modules held the package.
 */
import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { build } from 'esbuild'
import { standaloneExternals } from '../scripts/standalone-externals.mjs'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }) })

/** A standalone directory whose node_modules holds a copy of `packages` (from the repo's). */
function standalone(packages: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'ut-standalone-'))
  dirs.push(dir)
  writeFileSync(path.join(dir, 'server.js'), '')
  for (const pkg of packages) {
    mkdirSync(path.join(dir, 'node_modules', pkg), { recursive: true })
    cpSync(path.join(process.cwd(), 'node_modules', pkg), path.join(dir, 'node_modules', pkg), { recursive: true })
  }
  return dir
}

async function bundle(dir: string, source: string): Promise<string> {
  const entry = path.join(dir, 'entry.mjs')
  writeFileSync(entry, source)
  const outfile = path.join(dir, 'out.cjs')
  await build({
    entryPoints: [entry], outfile, bundle: true, platform: 'node', format: 'cjs', target: 'node20',
    // Resolve the entry's imports from the repository, as the real builds do.
    nodePaths: [path.join(process.cwd(), 'node_modules')],
    plugins: [standaloneExternals(dir)], logLevel: 'silent',
  })
  return outfile
}

describe('standaloneExternals', () => {
  it('bundles an ESM-only package (no "require" condition) instead of leaving a require() that cannot load it', async () => {
    const dir = standalone(['xml-naming'])
    const out = await bundle(dir, `import { name } from 'xml-naming'\nconsole.log(JSON.stringify(name('a:b')))\n`)
    expect(readFileSync(out, 'utf8')).not.toMatch(/require\("xml-naming"\)/)
    expect(execFileSync(process.execPath, [out], { cwd: dir, encoding: 'utf8' }).trim()).toBe('true')
  })

  it('keeps a package require() can load from the standalone node_modules external', async () => {
    const dir = standalone(['fast-xml-parser'])
    const out = await bundle(dir, `import { XMLParser } from 'fast-xml-parser'\nconsole.log(new XMLParser().parse('<a>1</a>').a)\n`)
    expect(readFileSync(out, 'utf8')).toMatch(/require\("fast-xml-parser"\)/)
    expect(execFileSync(process.execPath, [out], { cwd: dir, encoding: 'utf8' }).trim()).toBe('1')
  })

  it('leaves a package that resolves nowhere external (an optional driver left out of the image)', async () => {
    const dir = standalone([])
    const out = await bundle(dir, `export const load = () => import('ut-no-such-package-xyz')\n`)
    expect(readFileSync(out, 'utf8')).toMatch(/import\("ut-no-such-package-xyz"\)/)
  })
})
