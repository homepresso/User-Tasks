/**
 * The release version in one place, and the 0.x → 1.0 jump.
 *  - package.json's version is what the app reports (/api/version, health,
 *    extension checks). Everything that names the release by hand must match
 *    it: the Compose default image, the Helm chart's appVersion (the default
 *    image tag and the offline bundle's name), the npm packages and the
 *    version strings compiled into the CLI, the admin CLI and the SDK.
 *  - Extension ranges: every manifest in this repository accepts 1.0.0, and the
 *    range checker treats 0.4.x → 1.0.0 as a new major (a caret range on 0.4
 *    must not silently accept it).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { compareSemver, satisfiesRange } from '@/lib/packages/semver'

const ROOT = path.join(__dirname, '..')
const read = (file: string) => readFileSync(path.join(ROOT, file), 'utf8')
const json = (file: string) => JSON.parse(read(file)) as Record<string, unknown> & { version: string }
const VERSION = json('package.json').version

describe('release version', () => {
  it('is a plain release version', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('the Compose default image is this release', () => {
    expect(read('docker-compose.yml')).toContain(`ghcr.io/homepresso/usertasks:${VERSION}}`)
  })

  it("the Helm chart's appVersion is this release (default image tag, offline bundle name)", () => {
    const chart = read('deploy/helm/usertasks/Chart.yaml')
    expect(chart.match(/^appVersion:\s*"?([^"\n]+)"?/m)?.[1]).toBe(VERSION)
  })

  it('the lockfile agrees with every workspace package', () => {
    const lock = json('package-lock.json') as unknown as { version: string; packages: Record<string, { version?: string; dependencies?: Record<string, string> }> }
    expect(lock.version).toBe(VERSION)
    expect(lock.packages[''].version).toBe(VERSION)
    for (const name of ['sdk', 'cli', 'admin', 'form-control', 'action', 'pg-query', 'gateway']) {
      const pkg = json(`packages/${name}/package.json`)
      expect(lock.packages[`packages/${name}`]?.version, name).toBe(pkg.version)
    }
    const cli = json('packages/cli/package.json') as unknown as { dependencies: Record<string, string> }
    expect(cli.dependencies['@user-tasks/sdk']).toBe(json('packages/sdk/package.json').version)
    expect(lock.packages['packages/cli'].dependencies?.['@user-tasks/sdk']).toBe(json('packages/sdk/package.json').version)
  })

  it('version strings compiled into the CLI, admin CLI and SDK match their packages', () => {
    expect(read('packages/cli/src/runtime.ts')).toContain(`export const CLI_VERSION = '${json('packages/cli/package.json').version}'`)
    expect(read('packages/admin/src/cli.ts')).toContain(`export const VERSION = '${json('packages/admin/package.json').version}'`)
    expect(read('packages/sdk/src/client.ts')).toContain(`'usertasks-sdk/${json('packages/sdk/package.json').version}'`)
  })
})

describe('0.4.x → 1.0.0', () => {
  it('is newer, by number not by text', () => {
    expect(compareSemver('1.0.0', '0.4.7')).toBe(1)
    expect(compareSemver('0.4.7', '1.0.0')).toBe(-1)
    expect(compareSemver('1.0.0', '0.10.0')).toBe(1)
    expect(compareSemver('1.0.0', '1.0.0-rc.1')).toBe(1)
  })

  it('extension manifests in this repository accept 1.0.0', () => {
    const manifest = json('extensions/example-hello/usertasks-extension.json') as unknown as { engines: { usertasks: string } }
    expect(satisfiesRange('1.0.0', manifest.engines.usertasks)).toBe(true)
    expect(satisfiesRange(VERSION, manifest.engines.usertasks)).toBe(true)
    // The range the extension docs tell authors to copy.
    const documented = read('lib/docs/content/extensions.ts').match(/"usertasks": "([^"]+)"/)?.[1]
    expect(documented).toBeTruthy()
    expect(satisfiesRange('1.0.0', documented!)).toBe(true)
  })

  it('ranges that stop at 0.x do not accept 1.0.0 (semver caret on a 0.x version)', () => {
    expect(satisfiesRange('1.0.0', '^0.4.0')).toBe(false)
    expect(satisfiesRange('1.0.0', '~0.4.7')).toBe(false)
    expect(satisfiesRange('1.0.0', '>=0.1.0 <2.0.0')).toBe(true)
    expect(satisfiesRange('1.0.0', '>=0.3.0 <2.0.0')).toBe(true)
    expect(satisfiesRange('1.0.0', '>=0.1.0')).toBe(true)
  })
})
