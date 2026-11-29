/**
 * The UserTasks Instance step (instance admins only) is not offered in the
 * workflow designer's palette to anyone else. The server already refuses it
 * at run time for runs not started by an instance admin
 * (lib/services/instance-admin/workflow-step.ts whoRuns).
 */
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { INSTANCE_ADMIN_NODE_TYPES, NODE_CATALOG } from '@/lib/workflow-schema'

const read = (rel: string) => readFileSync(path.join(__dirname, '..', rel), 'utf8')

describe('UserTasks Instance step visibility', () => {
  it('is in the catalog and marked instance-admin only', () => {
    expect(NODE_CATALOG.some((n) => n.type === 'instance_admin')).toBe(true)
    expect(INSTANCE_ADMIN_NODE_TYPES.has('instance_admin')).toBe(true)
  })

  it('the palette lists, favourites and searches only the filtered catalog, shown to instance admins only', () => {
    const palette = read('components/automations/node-palette.tsx')
    expect(palette).toContain('const catalog = NODE_CATALOG.filter((n) => instanceAdmin || !INSTANCE_ADMIN_NODE_TYPES.has(n.type))')
    expect(palette).toContain('canViewInfrastructureAction')
    // Every list in the palette reads the filtered catalog, never NODE_CATALOG directly.
    const uses = palette.match(/NODE_CATALOG\./g) ?? []
    expect(uses).toHaveLength(1)
    expect(palette).toContain('const favoriteItems = catalog.filter(')
    expect(palette).toContain('const items = catalog.filter((n) => n.category === cat.key')
  })

  it('the run-time guard stays: only a run started by an instance admin may use it', () => {
    const step = read('lib/services/instance-admin/workflow-step.ts')
    expect(step).toContain("Only UserTasks instance admins can run this step")
    expect(step).toContain('if (!who.admin) throw ServiceError.forbidden(who.reason)')
  })
})
