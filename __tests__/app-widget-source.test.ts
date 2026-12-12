/**
 * F7: a rollup widget's data says which source answered (flat table or real
 * time) and why it fell back — read by the builder chip and the viewer's
 * info tooltip. No snapshots: the rollups are exact and current.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const scope = vi.hoisted(() => ({ value: { kind: 'all' } as any })) // eslint-disable-line @typescript-eslint/no-explicit-any
vi.mock('@/lib/services/run-visibility', () => ({ resolveRunScope: async () => scope.value, runScopeFilter: () => null }))
vi.mock('@/lib/services/query-settings-loader', () => ({}))
vi.mock('@/lib/services/home', () => ({ myTeams: async () => [], shapeTasks: async () => [], TASK_COLUMNS: 'id' }))

import { rollupFacts, widgetSourceInfo, withWidgetDataSource } from '@/lib/services/app-widget-rollups'
import { setRollupCacheStoreForTests } from '@/lib/report-rollups/cache'
import { resetRollupAvailability } from '@/lib/services/report-rollups'
import type { ServiceContext } from '@/lib/services/context'

const ME = '1f2504e0-4f89-41d3-9a0c-0305e82c3301'
function makeCtx(perms: string[], opts: { dirty?: number; runDays?: 'ok' | 'not_covered' } = {}) {
  const supabase = {
    rpc: async (fn: string) => {
      if (fn === 'report_rollup_tenant_freshness') return { data: { installed: true, done: true, dirty_ranges: opts.dirty ?? 0 }, error: null }
      if (fn === 'report_rollup_run_days') return opts.runDays === 'not_covered' ? { data: { ok: false, reason: 'not_covered' }, error: null } : { data: { ok: true, cols: ['workflow_id', 'day', 'runs', 'st_completed'], rows: [[null, '2026-11-20', 2, 2]] }, error: null }
      return { data: null, error: { message: 'unexpected', code: 'XX000' } }
    },
  }
  return { supabase, tenantId: opts.dirty ? 't-src-dirty' : 't-src', actorId: ME, permissions: new Set(perms), authKind: 'session', source: 'ui' } as unknown as ServiceContext
}
const ds = (mode: 'auto' | 'rollup' | 'live', level: 'workspace' | 'widget' = 'workspace') => ({ service: 'app_widgets' as const, mode, level, cacheTtlMs: 0 })
const range = { from: new Date('2026-11-01T00:00:00Z'), to: null }

describe('which source a widget used, and why', () => {
  beforeEach(() => { resetRollupAvailability(); setRollupCacheStoreForTests(null); scope.value = { kind: 'all' } })

  it('the flat table answered (Automatic, the default)', async () => {
    const ctx = withWidgetDataSource(makeCtx(['workflows.view_runs']), ds('auto'))
    expect(await rollupFacts(ctx, 'runs', {}, range, ['status'])).not.toBeNull()
    expect(widgetSourceInfo(ctx)).toEqual({ mode: 'auto', level: 'workspace', used: 'rollup', reason: null })
  })

  it('real time chosen on the widget', async () => {
    const ctx = withWidgetDataSource(makeCtx(['workflows.view_runs']), ds('live', 'widget'))
    expect(await rollupFacts(ctx, 'runs', {}, range, ['status'])).toBeNull()
    expect(widgetSourceInfo(ctx)).toMatchObject({ used: 'live', reason: 'Real time is chosen on this widget' })
  })

  it('fall-backs say why: grouping, person filter, per-run access, data tables, not covered, catching up', async () => {
    const why = async (c: ServiceContext, mode: 'auto' | 'rollup', src: 'runs' | 'table_rows', config: Record<string, unknown>, dims: string[]) => {
      const ctx = withWidgetDataSource(c, ds(mode))
      await rollupFacts(ctx, src, config, range, dims)
      return widgetSourceInfo(ctx)
    }
    expect((await why(makeCtx(["workflows.view_runs"]), "rollup", "runs", {}, ["field"]))?.reason).toBe('The flat table can’t group by a form or table field')
    expect((await why(makeCtx(['workflows.view_runs']), 'rollup', 'runs', { person: ME }, ['status']))?.reason).toBe('A person filter needs every row')
    scope.value = { kind: 'scoped', userId: ME, workflowIds: [], runIds: ['9f2504e0-4f89-41d3-9a0c-0305e82c3301'] }
    expect((await why(makeCtx(['workflows.view_queue']), 'rollup', 'runs', {}, ['status']))?.reason).toMatch(/per run, not per workflow/)
    scope.value = { kind: 'all' }
    expect((await why(makeCtx([]), 'rollup', 'table_rows', {}, ['status']))?.reason).toMatch(/Data table rows are always read in real time/)
    expect((await why(makeCtx(['workflows.view_runs'], { runDays: 'not_covered' }), 'rollup', 'runs', {}, ['status']))?.reason).toMatch(/doesn’t cover this period/)
    expect((await why(makeCtx(['workflows.view_runs'], { dirty: 2 }), 'auto', 'runs', {}, ['status']))?.reason).toMatch(/catching up/)
  })

  it('a context without a widget data source reports nothing', () => {
    expect(widgetSourceInfo(makeCtx([]))).toBeNull()
  })
})

describe('shown in the builder and to viewers', () => {
  it('the widget draws the source (chip in the builder, info mark for viewers) and settings explain who controls it', async () => {
    const { readFileSync } = await import('node:fs')
    const view = readFileSync('components/apps/widgets/widget-view.tsx', 'utf8')
    expect(view).toMatch(/meta\?\.data\?\.data_source && <SourceBadge source=\{meta\.data\.data_source\} builder=\{!!context\.preview\} \/>/)
    expect(view).toMatch(/Read in real time\$\{source\.reason/)
    const settings = readFileSync('components/apps/widget-settings.tsx', 'utf8')
    expect(settings).toMatch(/disabled=\{!data\.allowed\}/)
    expect(settings).toMatch(/sets this in Settings → Query/)
    const service = readFileSync('lib/services/app-widgets.ts', 'utf8')
    expect(service).toMatch(/const source = widgetSourceInfo\(wctx\)/)
  })
})
