import { ServiceError, type ServiceContext } from '../context'
import { instanceDb, isInstanceAdmin, isInstanceAdminUser } from './access'

/**
 * Who may AUTHOR instance-admin power (pen test F-3, confused deputy).
 *
 * The "UserTasks instance" workflow step (`instance_admin`) and the app rule
 * actions `instance_read` / `instance_action` act across workspaces with an
 * instance admin's identity. Whoever writes them decides what an instance
 * admin's click or run does, so:
 *
 *  - adding or changing one, and publishing anything that contains one, is
 *    for instance admins only (assertInstanceAuthoring);
 *  - at run time the published definition must still be vouched for by an
 *    instance admin: the workflow's owner AND the publisher of the running
 *    version (workflow-step.ts), the app's publisher (app rules) — in every
 *    mode, so a workspace member who edits the definition behind the
 *    service layer still can't borrow an admin's power.
 *
 * The Cloud admin app keeps working: an instance admin installs its package,
 * so they create and publish its workflows and app.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped node / rule JSON */

export const INSTANCE_NODE_TYPES: ReadonlySet<string> = new Set(['instance_admin'])
export const INSTANCE_RULE_TYPES: ReadonlySet<string> = new Set(['instance_read', 'instance_action'])

/** Every object inside `value` whose `type` is one of `types` (deep). */
export function instanceItems(value: unknown, types: ReadonlySet<string>, out: Array<Record<string, unknown>> = [], depth = 0): Array<Record<string, unknown>> {
  if (depth > 40 || value === null || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    for (const v of value) instanceItems(v, types, out, depth + 1)
    return out
  }
  const obj = value as Record<string, unknown>
  if (typeof obj.type === 'string' && types.has(obj.type)) out.push(obj)
  for (const v of Object.values(obj)) instanceItems(v, types, out, depth + 1)
  return out
}

const fingerprint = (items: Array<Record<string, unknown>>) => new Set(items.map((i) => JSON.stringify(i)))

/** True when `after` adds or changes an instance item that `before` didn't have verbatim. */
export function instanceItemsChanged(before: unknown, after: unknown, types: ReadonlySet<string>): boolean {
  const old = fingerprint(instanceItems(before, types))
  return instanceItems(after, types).some((i) => !old.has(JSON.stringify(i)))
}

/**
 * Refuse unless the caller is an instance admin. `what`: e.g. 'UserTasks
 * instance steps'. Call when a save adds / changes instance items
 * (instanceItemsChanged) and on every publish that contains any.
 */
export async function assertInstanceAuthoring(ctx: ServiceContext, what: string): Promise<void> {
  if (await isInstanceAdmin(ctx)) return
  throw ServiceError.forbidden(`${what} act across workspaces: only a UserTasks instance admin can add, change or publish them`)
}

/** Save gate: a write that adds or changes instance items needs an instance admin. */
export async function assertInstanceSave(ctx: ServiceContext, before: unknown, after: unknown, kind: 'workflow' | 'app'): Promise<void> {
  const types = kind === 'workflow' ? INSTANCE_NODE_TYPES : INSTANCE_RULE_TYPES
  if (!instanceItemsChanged(before, after, types)) return
  await assertInstanceAuthoring(ctx, kind === 'workflow' ? 'UserTasks instance steps' : 'UserTasks instance app rules')
}

/** Publish gate: publishing a definition that contains instance items needs an instance admin. */
export async function assertInstancePublish(ctx: ServiceContext, definition: unknown, kind: 'workflow' | 'app'): Promise<void> {
  const types = kind === 'workflow' ? INSTANCE_NODE_TYPES : INSTANCE_RULE_TYPES
  if (!instanceItems(definition, types).length) return
  await assertInstanceAuthoring(ctx, kind === 'workflow' ? 'UserTasks instance steps' : 'UserTasks instance app rules')
}

/**
 * Run-time vouching for an app rule's instance action: the app's live
 * version (or, for an editor's draft preview, the draft's last saver) must
 * be an instance admin.
 */
export async function assertAppVouchedForInstance(tenantId: string, appId: string, preview: boolean): Promise<void> {
  const { data: app } = await (instanceDb() as any).from('apps').select('published_by, draft_updated_by').eq('id', appId).eq('tenant_id', tenantId).maybeSingle()
  const who = preview ? app?.draft_updated_by : app?.published_by
  const ok = who ? (await isInstanceAdminUser(String(who))).ok : false
  if (!ok) throw ServiceError.forbidden(preview
    ? 'This draft’s instance rule was last saved by someone who is not a UserTasks instance admin'
    : 'This app’s instance rule runs only when a UserTasks instance admin published the app: ask one to publish it again')
}
