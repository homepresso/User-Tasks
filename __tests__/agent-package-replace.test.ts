/**
 * The Agent packaging a build into a name that is already taken
 * (lib/assistants/tools/solution-package.ts checkPackageOption):
 *
 * - the old authored package is effectively deleted (none of its items exist
 *   here any more, e.g. uninstalled and the rest removed): no question — the
 *   card says it replaces the old package, and the build deletes the stale
 *   record (packages_delete) before creating the new one;
 * - the old package is live: the card refuses and the model asks "Add to
 *   package" / "Replace package" / "New package" (Packages → Authored here);
 * - "Replace package": a red confirm naming the old package and version; the
 *   run deletes the old authored package through packages_delete (the
 *   service's packages.manage check and audit) and creates the new one;
 *   installed copies are never touched;
 * - add_to is unchanged.
 * The "effectively deleted" rule itself: lib/packages/items isPackageEffectivelyDeleted.
 */
import { describe, expect, it } from 'vitest'
import { designerTools } from '@/lib/assistants/tools/designer'
import { checkPackageOption, packageItems, normalizePackageOption } from '@/lib/assistants/tools/solution-package'
import { isPackageEffectivelyDeleted } from '@/lib/packages/items'
import { requiredToolPermission } from '@/lib/mcp/authz'
import type { AssistantEvent } from '@/lib/assistants/types'
import type { AssistantToolDef } from '@/lib/assistants/engine'
import { purchaseRequestPlan } from './fixtures/purchase-request-plan'

/* eslint-disable @typescript-eslint/no-explicit-any */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const OLD = { id: uuid(800), name: 'Purchase requests', slug: 'purchase-requests', latest_version: '1.2.0' }
const BUILDER = ['workflows.view', 'workflows.create', 'workflows.edit', 'forms.view', 'forms.create', 'forms.edit', 'data.view', 'data.create', 'data.edit_schema', 'reports.view', 'reports.create', 'reports.edit_own']
const PACKAGER = [...BUILDER, 'packages.view', 'packages.manage', 'packages.install']
const INSTALL_TOOLS = ['packages_uninstall', 'packages_install_detach', 'packages_install_adopt', 'packages_upgrade', 'packages_complete_setup']
const tool = (tools: AssistantToolDef[], name: string) => tools.find((t) => t.name === name)!
const env = (events: AssistantEvent[] = []) => ({ emit: (e: AssistantEvent) => events.push(e), toolCallId: 'p1' })
const remaining = (stale: boolean) => ({ own_items: 5, own_items_existing: stale ? 0 : 3, version_items: 5, version_items_existing: stale ? 0 : 3, effectively_deleted: stale })

/** A fake MCP server (the real tool catalog validates the arguments). `stale`: the old package's items are all gone. */
function fakeServer(opts: { stale?: boolean; denyDelete?: boolean } = {}) {
  let n = 100
  let packages: any[] = [OLD]
  const calls: Array<{ tool: string; args: any }> = []
  const payload = (name: string, args: any): any => {
    if (name === 'packages_list') return { packages }
    if (name === 'packages_items_list') return { package: OLD, items: [], remaining: remaining(Boolean(opts.stale)), install: null }
    if (name === 'packages_get') return { package: packages.find((p) => p.id === args.package_id || p.slug === args.package_id), versions: [] }
    if (name === 'packages_delete') { packages = packages.filter((p) => p.id !== args.package_id); return { deleted: true, id: args.package_id } }
    if (name === 'packages_create') { const p = { id: uuid(900), name: args.name, slug: 'purchase-requests', latest_version: null }; packages = [...packages, p]; return { package: p } }
    if (name === 'packages_update') return { package: { ...OLD } }
    if (name === 'packages_build') return { version: { version: args.version ?? '1.3.0' }, manifest: {}, warnings: [], file_name: 'x.utpkg' }
    if (name === 'packages_install') return { install: { id: uuid(901) }, dry_run: false }
    const id = uuid(++n)
    if (name === 'forms_create') return { created: true, form: { id, name: args.name } }
    if (name === 'workflows_create') return { workflow: { id, name: args.name } }
    if (name === 'reports_create') return { created: true, report: { id, name: args.name } }
    if (name === 'decision_tables_create') return { created: true, decision_table: { id, name: args.name } }
    return { created: true, table: { id, name: args.name } }
  }
  const server = {
    getHandler: (name: string) => async (args: any) => {
      calls.push({ tool: name, args })
      if (name === 'packages_delete' && opts.denyDelete) return { isError: true, content: [{ type: 'text', text: "Error: Forbidden: requires 'packages.manage'" }] }
      return { content: [{ type: 'text', text: JSON.stringify(payload(name, args)) }] }
    },
  }
  return { server: server as any, calls }
}

describe('isPackageEffectivelyDeleted', () => {
  it('is true only when none of its own items and none of its latest version items exist', () => {
    expect(isPackageEffectivelyDeleted({ own_items: 5, own_items_existing: 0, version_items: 6, version_items_existing: 0 })).toBe(true)
    expect(isPackageEffectivelyDeleted({ own_items: 5, own_items_existing: 1, version_items: 6, version_items_existing: 1 })).toBe(false)
    // An item removed from the draft but still in the built version keeps it alive.
    expect(isPackageEffectivelyDeleted({ own_items: 5, own_items_existing: 0, version_items: 6, version_items_existing: 1 })).toBe(false)
    expect(isPackageEffectivelyDeleted({ own_items: 2, own_items_existing: 1, version_items: 0, version_items_existing: 0 })).toBe(false)
    // Never built, every root deleted.
    expect(isPackageEffectivelyDeleted({ own_items: 2, own_items_existing: 0, version_items: 0, version_items_existing: 0 })).toBe(true)
    // Names nothing at all: nothing to judge.
    expect(isPackageEffectivelyDeleted({ own_items: 0, own_items_existing: 0, version_items: 0, version_items_existing: 0 })).toBe(false)
  })
})

describe('packaging into a taken name', () => {
  it('a stale package (its items were deleted): no question, the card says it replaces it, the build deletes it and creates the new one', async () => {
    const { server, calls } = fakeServer({ stale: true })
    const t = tool(designerTools({ server, permissions: new Set(PACKAGER), allTools: true }), 'build_plan')
    const plan = purchaseRequestPlan()
    const card = await t.confirm!(plan)
    expect(card.lines).toContain('Replaces the old “Purchase requests” package (its items were deleted).')
    expect(card.danger).toBeUndefined()
    expect(card.confirm_label).toBe('Build all')
    expect(calls.find((c) => c.tool === 'packages_items_list')!.args).toEqual({ package_id: OLD.id })
    expect(calls.some((c) => c.tool === 'packages_delete')).toBe(false)

    calls.length = 0
    const events: AssistantEvent[] = []
    const { result }: any = await t.run(plan, env(events))
    expect(result.status).toBe('completed')
    const pkgCalls = calls.filter((c) => c.tool.startsWith('packages_')).map((c) => c.tool)
    expect(pkgCalls.indexOf('packages_delete')).toBeGreaterThan(-1)
    expect(pkgCalls.indexOf('packages_delete')).toBeLessThan(pkgCalls.indexOf('packages_create'))
    expect(calls.find((c) => c.tool === 'packages_delete')!.args).toEqual({ package_id: OLD.id })
    expect(calls.find((c) => c.tool === 'packages_create')!.args.name).toBe('Purchase requests')
    expect(result.package).toMatchObject({ status: 'packaged', replaced: { id: OLD.id, name: 'Purchase requests', version: '1.2.0' }, package: { version: '1.0.0' } })
    expect(result.package.note).toMatch(/replacing the old “Purchase requests” package/)
    expect(events).toContainEqual(expect.objectContaining({ type: 'changed', kind: 'package', id: OLD.id, action: 'deleted' }))
    for (const name of INSTALL_TOOLS) expect(pkgCalls).not.toContain(name)
  })

  it('a live package: the card refuses and asks Add / Replace / New package, naming Packages → Authored here', async () => {
    const { server, calls } = fakeServer()
    const t = tool(designerTools({ server, permissions: new Set(PACKAGER), allTools: true }), 'build_plan')
    const err = await t.confirm!(purchaseRequestPlan()).then(() => null, (e: Error) => e.message)
    expect(err).toMatch(/already exists in this workspace \(Packages → Authored here\)/)
    expect(err).toContain('"Add to package Purchase requests"')
    expect(err).toContain('"Replace package Purchase requests"')
    expect(err).toContain('"New package"')
    expect(err).toContain(`package.add_to: "${OLD.id}"`)
    expect(err).toContain(`package.replace: "${OLD.id}"`)
    expect(calls.some((c) => c.tool === 'packages_delete')).toBe(false)
  })

  it('an unknown liveness (the items list fails) is treated as live: it asks', async () => {
    const call = async (name: string) => (name === 'packages_list' ? { packages: [OLD] } : { error: 'boom' })
    await expect(checkPackageOption({ name: 'Purchase requests' }, call)).rejects.toThrow(/Replace package Purchase requests/)
  })

  it('"Replace package": a red confirm naming the old package and version; the run deletes it and creates the new one, installs untouched', async () => {
    const { server, calls } = fakeServer()
    const t = tool(designerTools({ server, permissions: new Set(PACKAGER), allTools: true }), 'build_plan')
    const plan = { ...purchaseRequestPlan(), package: { name: 'Purchase requests', replace: OLD.id } }
    const card = await t.confirm!(plan)
    expect(card.danger).toBe(true)
    expect(card.confirm_label).toBe('Build all and replace package')
    expect(card.lines.join('\n')).toContain('Replaces package “Purchase requests” 1.2.0 (Packages → Authored here)')
    expect(card.warnings.join('\n')).toMatch(/Installed copies of “Purchase requests” .* are not touched/)
    expect(card.preview!.rows.at(-1)!.join(' ')).toMatch(/replaces the old “Purchase requests” package/)

    calls.length = 0
    const { result }: any = await t.run(plan, env())
    const pkgCalls = calls.filter((c) => c.tool.startsWith('packages_')).map((c) => c.tool)
    expect(pkgCalls.slice(pkgCalls.indexOf('packages_get'))).toEqual(['packages_get', 'packages_delete', 'packages_create', 'packages_build', 'packages_install'])
    expect(result.package).toMatchObject({ status: 'packaged', replaced: { id: OLD.id, version: '1.2.0' }, package: { id: uuid(900), version: '1.0.0', added_to_existing: false } })
    for (const name of INSTALL_TOOLS) expect(pkgCalls).not.toContain(name)
  })

  it('package_solution offers the same replace (title, red confirm)', async () => {
    const { server, calls } = fakeServer()
    const t = tool(designerTools({ server, permissions: new Set(PACKAGER), allTools: true }), 'package_solution')
    const args = { name: 'Purchase requests', replace: OLD.id, items: [{ kind: 'form', id: uuid(1), name: 'Request' }] }
    const card = await t.confirm!(args)
    expect(card).toMatchObject({ title: 'Replace package “Purchase requests”', danger: true, confirm_label: 'Replace package' })
    const { result }: any = await t.run(args, env())
    expect(result).toMatchObject({ status: 'packaged', replaced: { id: OLD.id } })
    expect(calls.map((c) => c.tool)).toContain('packages_delete')
  })

  it('add_to is unchanged: adds the items as a new version, nothing is deleted', async () => {
    const { server, calls } = fakeServer()
    const t = tool(designerTools({ server, permissions: new Set(PACKAGER), allTools: true }), 'build_plan')
    const plan = { ...purchaseRequestPlan(), package: { add_to: OLD.id } }
    const card = await t.confirm!(plan)
    expect(card.lines.join(' ')).toMatch(/Packaged as: Purchase requests \(adds these items; new version after 1\.2\.0\)/)
    expect(card.danger).toBeUndefined()
    await t.run(plan, env())
    const pkgCalls = calls.map((c) => c.tool).filter((n) => n.startsWith('packages_') && n !== 'packages_list')
    expect(pkgCalls).toEqual(['packages_update', 'packages_build', 'packages_install'])
    expect(calls.find((c) => c.tool === 'packages_build')!.args).toMatchObject({ bump: 'minor' })
  })

  it('add_to and replace together are refused; replace must name a real package', async () => {
    expect(() => normalizePackageOption({ name: 'X', add_to: OLD.id, replace: OLD.id })).toThrow(/not both/)
    const call = async (name: string) => (name === 'packages_list' ? { packages: [OLD] } : {})
    await expect(checkPackageOption({ name: 'X', replace: uuid(5) }, call)).rejects.toThrow(/no package/)
  })

  it('permissions: replace goes through packages_delete (packages.manage); without it nothing is deleted or created', async () => {
    expect(requiredToolPermission('packages_delete')).toBe('packages.manage')
    // Without Manage packages, packaging (and so replacing) is skipped before any package tool runs.
    const noManage = fakeServer()
    const card = await tool(designerTools({ server: noManage.server, permissions: new Set([...BUILDER, 'packages.view']), allTools: true }), 'build_plan').confirm!({ ...purchaseRequestPlan(), package: { name: 'Purchase requests', replace: OLD.id } })
    expect(card.warnings.join(' ')).toMatch(/Packaging is skipped: .*packages\.manage/)
    expect(noManage.calls.some((c) => c.tool.startsWith('packages_'))).toBe(false)
    // The service refuses the delete: the new package is not created.
    const denied = fakeServer({ denyDelete: true })
    const call = async (name: string, args: any) => JSON.parse((await denied.server.getHandler(name)(args)).content[0].text.replace(/^Error: (.*)$/, '{"error":"$1"}'))
    const r = await packageItems([{ kind: 'form', id: uuid(1) }], { name: 'Purchase requests', replace: OLD.id }, { call, access: { manage: true, install: true, share: false } })
    expect(r.status).toBe('failed')
    expect(r.error).toMatch(/could not be deleted, so nothing was packaged/)
    expect(denied.calls.map((c) => c.tool)).not.toContain('packages_create')
  })
})
