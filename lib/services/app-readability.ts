/**
 * App readability tips for an app's draft (lib/apps/readability.ts): the
 * app, all its pages and the start inputs of the workflows its buttons and
 * rules start. Returned with the app writes (MCP apps_create / apps_update /
 * apps_page_create / apps_page_update / apps_apply_spec) and read by the
 * builder's Checks ("apps.readability"). Advisory: never blocks a save, and
 * a failure to compute is an empty list.
 */

import { getDb, type ServiceContext } from './context'
import { getApp, listPages } from './apps'
import { appReadabilityChecks, type AppReadabilityCheck, type ReadabilityPage, type WorkflowInputs } from '@/lib/apps/readability'

/* eslint-disable @typescript-eslint/no-explicit-any -- workflow rows */

/** The page being edited in the builder (not saved yet) replaces the stored one. */
export interface ReadabilityDraftPage { page_id: string; title?: string; icon?: string | null; layout?: unknown; filters?: unknown }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function getAppReadability(ctx: ServiceContext, appKey: string, draft?: ReadabilityDraftPage | null): Promise<AppReadabilityCheck[]> {
  try {
    const [app, pages] = await Promise.all([getApp(ctx, appKey, { version: 'draft' }), listPages(ctx, appKey, { version: 'draft' })])
    const hidden = new Map(app.pages.map((p) => [p.slug, Boolean(p.hidden)]))
    const list: ReadabilityPage[] = pages.map((p) => {
      const edited = draft && (draft.page_id === p.id || draft.page_id === p.slug) ? draft : null
      return {
        slug: p.slug,
        title: edited?.title ?? p.title,
        icon: edited?.icon !== undefined ? edited.icon : p.icon,
        hidden: hidden.get(p.slug) ?? Boolean((p.layout as any)?.options?.hidden),
        layout: (edited?.layout ?? p.layout) as ReadabilityPage['layout'],
        filters: (edited?.filters ?? p.filters) as ReadabilityPage['filters'],
      }
    })
    const ids = new Set<string>()
    const collect = (v: unknown) => {
      if (Array.isArray(v)) { v.forEach(collect); return }
      if (!v || typeof v !== 'object') return
      const o = v as Record<string, unknown>
      if ((o.type === 'start_workflow' || o.kind === 'start_workflow') && typeof o.workflow_id === 'string' && UUID.test(o.workflow_id)) ids.add(o.workflow_id)
      Object.values(o).forEach(collect)
    }
    collect(app.rules)
    for (const p of list) collect(p.layout)
    const workflows: WorkflowInputs = {}
    if (ids.size) {
      const { data } = await (getDb(ctx) as any).from('workflows').select('id, name, user_variables').eq('tenant_id', ctx.tenantId).in('id', [...ids].slice(0, 100))
      for (const w of data ?? []) {
        workflows[w.id] = { name: w.name, variables: (Array.isArray(w.user_variables) ? w.user_variables : []).filter((v: any) => v && typeof v.name === 'string').map((v: any) => ({ name: v.name, required: v.required === true, defaultValue: v.defaultValue })) }
      }
    }
    return appReadabilityChecks({ menu: app.menu, rules: app.rules, pages: list }, workflows)
  } catch {
    return []
  }
}

/** A write result with the app's readability tips (and what to do with them). */
export async function withAppReadability<T extends object>(ctx: ServiceContext, appKey: string | null | undefined, result: T): Promise<T & { readability?: AppReadabilityCheck[]; readability_next_step?: string }> {
  if (!appKey) return result
  const readability = await getAppReadability(ctx, appKey)
  return {
    ...result,
    readability,
    ...(readability.some((c) => c.severity === 'warning') ? { readability_next_step: 'readability lists what would make the app hard to follow in the builder (unnamed rules, page titles, unreachable hidden pages, workflow inputs, filters nothing sets). Fix each with the hinted call.' } : {}),
  }
}
