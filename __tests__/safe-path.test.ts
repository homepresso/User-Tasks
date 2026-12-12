import { afterEach, describe, expect, it } from 'vitest'
import { isSafePath, safePathGet, safePathSet, UnsafePathError } from '@/lib/safe-path'
import { packPackage, unpackPackage } from '@/lib/packages/format'
import { fromPackageFiles, toPackageFiles } from '@/lib/packages/build'
import { applyRequirementValues, setAt, validateRequirements } from '@/lib/packages/requirements'
import { writeAssignee } from '@/lib/packages/assignees'
import { buildWrite } from '@/lib/connectors/firebase/firestore'
import { parseXml, xmlToJson } from '@/lib/documents/xml'
import { filesToManifest } from '@/lib/github-sync/layout'

/**
 * Prototype pollution through user / package property paths (pen test
 * 2026-12-09 IMP-1, IMP-8): one helper (lib/safe-path.ts), paths validated
 * when a package is read, and the other path setters fed by data.
 */
const POLLUTED = ['polluted', 'pollutedByPackage', 'pollutedByInstaller', 'pollutedFs']
afterEach(() => {
  for (const key of POLLUTED) delete (Object.prototype as any)[key]
})
const clean = () => POLLUTED.every((key) => ({} as any)[key] === undefined)

describe('safePathSet / safePathGet', () => {
  it('sets and creates containers on own properties', () => {
    const root: any = {}
    safePathSet(root, ['a', 0, 'b'], 1)
    expect(root).toEqual({ a: [{ b: 1 }] })
    safePathSet(root, ['a', 0, 'b'], undefined)
    expect(root).toEqual({ a: [{}] })
    safePathSet(root, ['x', 'y'], undefined) // deletes create nothing
    expect(root.x).toBeUndefined()
    expect(safePathGet(root, ['a', 0])).toEqual({})
    expect(safePathGet(root, ['toString'])).toBeUndefined() // inherited, not own
  })

  it('refuses __proto__, prototype, constructor and bad segments', () => {
    for (const path of [['__proto__', 'polluted'], ['constructor', 'prototype', 'polluted'], ['a', 'prototype'], ['a', -1], ['a', 1.5], [{}], [], 'a.b']) {
      expect(isSafePath(path), JSON.stringify(path)).toBe(false)
      expect(() => safePathSet({}, path as any, 1)).toThrow(UnsafePathError)
    }
    expect(safePathGet({}, ['__proto__'])).toBeUndefined()
    expect(clean()).toBe(true)
  })

  it('never writes through an inherited setter', () => {
    const proto = { set hook(_v: unknown) { throw new Error('setter called') } }
    const root = Object.create(proto)
    safePathSet(root, ['hook'], 1)
    expect(Object.getOwnPropertyDescriptor(root, 'hook')?.value).toBe(1)
  })
})

describe('package requirements (IMP-1 PoC)', () => {
  const wf = { id: '11111111-1111-4111-8111-111111111111', name: 'wf', nodes: [], edges: [] }
  const requirements = [
    { id: 'role:workflows:x', kind: 'role', ref: { section: 'workflows', asset_id: wf.id, name: 'r' }, label: 'Role', description: '', required: false,
      fields: [{ key: 'role', label: 'r', type: 'string', secret: false, default: '33333333-3333-4333-8333-333333333333', target: { section: 'workflows', asset_id: wf.id, path: ['__proto__', 'pollutedByPackage'] } }] },
    { id: 'env:workflows:y', kind: 'env', ref: { section: 'workflows', asset_id: wf.id, name: 'e' }, label: 'Env', description: '', required: false,
      fields: [{ key: 'v', label: 'v', type: 'string', secret: false, target: { section: 'workflows', asset_id: wf.id, path: ['constructor', 'prototype', 'pollutedByInstaller'] } }] },
    { id: '__proto__', kind: 'env', ref: { section: 'workflows', asset_id: wf.id, name: 'e' }, label: 'Env', description: '', required: false,
      fields: [{ key: 'polluted', label: 'v', type: 'string', secret: false, target: { section: 'workflows', asset_id: wf.id, path: ['config', 'x'] } }] },
    { id: 'env:workflows:ok', kind: 'env', ref: { section: 'workflows', asset_id: wf.id, name: 'e' }, label: 'Env', description: '', required: false,
      fields: [{ key: 'v', label: 'v', type: 'string', secret: false, target: { section: 'workflows', asset_id: wf.id, path: ['config', 'url'] } }] },
  ]

  it('reading the package drops unsafe requirements and marks it invalid', () => {
    const header = { id: '22222222-2222-4222-8222-222222222222', name: 'p', slug: 'p', version: '1.0.0', description: null, author: null, created_at: '2026-01-01', readme: null }
    const built = toPackageFiles({ header, assets: { workflows: [wf] }, data: {}, requirements, dependencies: [] } as any)
    const unpacked = unpackPackage(packPackage(built).bytes)
    const { contents, errors } = fromPackageFiles(unpacked.manifest, unpacked.files)
    expect(errors.filter((e) => /unsafe|not a valid requirement/.test(e))).toHaveLength(3)
    expect(contents.requirements.map((r) => r.id)).toEqual(['env:workflows:ok'])
    const manifest: any = { workflows: [structuredClone(wf)] }
    applyRequirementValues(manifest, contents.requirements, { 'env:workflows:ok': { v: 'https://x' } } as any, (_r, _f, v) => v)
    expect(manifest.workflows[0].config).toEqual({ url: 'https://x' })
    expect(clean()).toBe(true)
  })

  it('applying an unchecked requirement throws instead of polluting', () => {
    const manifest: any = { workflows: [structuredClone(wf)] }
    expect(() => applyRequirementValues(manifest, requirements.slice(0, 1) as any, {} as any, (_r, _f, v) => v)).toThrow(UnsafePathError)
    expect(() => setAt({}, ['__proto__', 'polluted'], 1)).toThrow(UnsafePathError)
    expect(validateRequirements(requirements).requirements).toHaveLength(1)
    expect(clean()).toBe(true)
  })

  it('writeAssignee refuses prototype paths and keeps its delete semantics', () => {
    const asset: any = { config: { assignee_id: 'a', team_id: 't' } }
    writeAssignee(asset, [{ path: ['config', 'assignee_id'], value: 'b' }, { path: ['config', 'team_id'], value: undefined }, { path: ['missing', 'x'], value: undefined }])
    expect(asset).toEqual({ config: { assignee_id: 'b' } })
    expect(() => writeAssignee(asset, [{ path: ['__proto__', 'polluted'], value: 'x' }])).toThrow(UnsafePathError)
    expect(clean()).toBe(true)
  })
})

describe('other data-fed setters', () => {
  it('Firestore dotted update keys cannot reach Object.prototype', () => {
    expect(() => buildWrite({ op: 'update', path: 'c/d', data: { '__proto__.pollutedFs': 1 } }, 'projects/p/databases/(default)/documents')).toThrow(/reserved/)
    const write = buildWrite({ op: 'update', path: 'c/d', data: { 'constructor.name': 'x', 'a.b': 1 } }, 'projects/p/databases/(default)/documents')
    expect(JSON.stringify(write)).toContain('constructor')
    expect(clean()).toBe(true)
  })

  it('xmlToJson keeps __proto__ / constructor elements as plain keys (IMP-8)', () => {
    const root = parseXml('<r a="1"><constructor>x</constructor><__proto__><polluted>1</polluted></__proto__><toString>y</toString><toString>z</toString></r>')
    const json = xmlToJson(root!) as any
    expect(Object.getPrototypeOf(json)).toBe(Object.prototype)
    expect(json.constructor).toBe('x')
    expect(Object.getOwnPropertyDescriptor(json, '__proto__')?.value).toEqual({ polluted: '1' })
    expect(json.toString).toEqual(['y', 'z'])
    expect(clean()).toBe(true)
  })

  it('github-sync layout ignores prototype asset types (IMP-8)', () => {
    const files = [
      { path: 'manifest.json', content: JSON.stringify({ index: [{ file: 'a.json', asset_type: '__proto__' }, { file: 'b.json', asset_type: 'constructor' }] }) },
      { path: 'a.json', content: JSON.stringify({ asset_type: '__proto__', asset: { polluted: 1 } }) },
      { path: 'b.json', content: JSON.stringify({ asset_type: 'constructor', asset: { id: 'x' } }) },
    ]
    for (const indexOnly of [false, true]) {
      const { manifest, errors } = filesToManifest(files, '', { indexOnly })
      expect(Object.keys(manifest)).toEqual(['format_version'])
      expect(errors.length).toBe(2)
    }
    expect(clean()).toBe(true)
  })
})
