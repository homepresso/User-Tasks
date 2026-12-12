/**
 * Designer assistant tools: the MCP tool implementations, in-process (server
 * only). Each assistant tool is the MCP tool of the same name, bound to a
 * context for the signed-in person exactly like a user API key would be
 * (keyType 'user', their user id, their resolved permissions) — so the same
 * per-tool authorisation (lib/mcp/authz), service checks, audit and
 * governance apply. Nothing is re-implemented here.
 *
 *  - Only an allowlist of tools is exposed (types.ts DESIGNER_READ_TOOLS /
 *    DESIGNER_WRITE_TOOLS), and of those only the ones the person's
 *    permissions allow (requiredToolPermission) — the model never sees the
 *    rest. No delete, toggle, run, secret or settings tool; the only
 *    publish is forms_publish (a form's draft), behind its confirmation card.
 *  - Write tools are mode 'write': the engine shows a confirmation card and
 *    runs them only after the person confirms.
 *  - Drafts only: arguments that would publish or activate are removed from
 *    the schema the model sees AND from the arguments before the call
 *    (workflows: is_active / publish; forms_update: save_to forced to
 *    'draft', so a form edit lands in its working draft and people keep the
 *    published version until the person publishes (forms_publish, which the
 *    Agent proposes only when asked, and which they confirm); custom
 *    actions: status forced to 'draft', no enable / host / data grants;
 *    form controls: module upload only, a new control is disabled right
 *    after it is created).
 */
import { formDesignerHref } from '@/lib/forms/designer-links'
import { getMcpToolCatalog, type McpContext, type McpToolServer } from '@/lib/mcp/server'
import { requiredToolPermission } from '@/lib/mcp/authz'
import { holdsPermission } from '@/lib/permissions'
import type { AssistantToolDef } from '../engine'
import { DESIGNER_READ_TOOLS, DESIGNER_WRITE_TOOLS } from '../types'
import { BLOCKING_PREFIX, draftFromArgs, formatIntegrityWarning, workflowWarnings } from '../workflow-check'
import type { WiringWarning } from '@/lib/workflow-wiring'
import { buildPlanTools, CREATE_TOOL, formSelfCheck } from './build-plan'
import { packageItemsTool, packageSolutionTool, shareToGalleryTool, type PackagingAccess, type SolutionPackageDeps } from './solution-package'
import { compactRead, COMPACT_READ_TOOLS, DETAIL_PARAM, NODE_IDS_PARAM, OUTLINE_PARAM, OUTLINE_READ_TOOLS } from './compact-reads'
import { ITEM_REFERENCE, NODE_REFERENCE_TOOL, nodeReferenceTool, referenceKindOf } from './node-reference'
import { themeChanges, themeChangesPreview, themeCheckError, themeReferenceTool } from './theme-reference'
import { hasAnimatedSuccessPage, withDefaultSuccessPage } from '@/lib/forms/success-defaults'
import { APP_WRITE_TOOLS, appWriteResult, describeAppWrite } from './apps'
import { hostsOf, linksIn, newLinks, textDiff } from '../card-diff'
import type { CardTextDiff } from '../types'
import { removalChecks } from './removal-checks'
import { applyWorkflowLayout, applyWorkflowPatch } from '@/lib/workflow-patch'
import { applyFormPatch } from '@/lib/forms/patch'
import { buildReport, renderBuildReport, type BuiltItem } from './build-report'
import { goLiveTools } from './go-live'
import { agentTestRun, dryRunFormSubmission } from '@/lib/services/workflow-agent-test'
import type { ServiceContext } from '@/lib/services/context'
import type { DesignGrantKind } from '@/lib/services/design-access'

/** Writes whose saved result is read back and reported. */
const REPORTED_WRITES = new Set(['forms_create', 'forms_update', 'forms_patch', 'workflows_create', 'workflows_update', 'workflows_patch', 'data_tables_create', 'data_tables_update_schema', 'decision_tables_create', 'decision_tables_update', 'agents_create'])
/** What the model does with a build report. */
export const REPORT_NOTE = 'Relay report_text to the person as it is (What I built / What needs your attention / Not live yet) — do not write your own summary. Fix what needs attention first when you can; offer the "Not live yet" steps (workflows_publish, forms_access_grant, agents_activate) only when the person wants it live.'

/* eslint-disable @typescript-eslint/no-explicit-any -- MCP payloads are JSON */

/** Arguments the model may never send, per tool (publish / activate / enable / grant / fetch-from-URL). */
export const FORBIDDEN_ARGS: Record<string, readonly string[]> = {
  // layout / auto_layout: the Agent keeps the server default (tidy a missing layout, arrange a flat form; deliberate layouts kept).
  workflows_create: ['is_active', 'publish', 'publish_notes', 'layout'],
  workflows_update: ['is_active', 'publish', 'publish_notes', 'layout'],
  forms_create: ['auto_layout'],
  forms_update: ['save_to', 'auto_layout'],
  forms_patch: ['save_to', 'expected_version'],
  workflow_activities_create: ['status'],
  workflow_activities_update: ['status', 'enabled', 'approved_hosts', 'data_grants'],
  form_controls_create: ['url', 'manifest_url', 'package_base64'],
  form_controls_update: ['enabled', 'approved_hosts'],
  agents_update: ['is_active'],
  email_templates_create: ['is_default'],
  email_templates_update: ['is_default'],
  // The Agent imports pasted CSV text (csv_text); files are imported in the Data area.
  data_rows_import: ['file_base64', 'sheet'],
}

/** Arguments forced on, per tool (drafts). */
const FORCED_ARGS: Record<string, Record<string, unknown>> = {
  workflows_create: { is_active: false },
  // Form edits go to the form's working draft (lib/services/form-design-drafts); forms_publish publishes it.
  forms_update: { save_to: 'draft' },
  forms_patch: { save_to: 'draft' },
  workflow_activities_create: { status: 'draft' },
  // A new workflow agent starts inactive (an admin turns it on after testing it in the playground).
  agents_create: { is_active: false },
}

/** Remove what a write may not do, force drafts. */
export function draftOnlyArgs(tool: string, args: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...args }
  for (const key of FORBIDDEN_ARGS[tool] ?? []) delete out[key]
  Object.assign(out, FORCED_ARGS[tool] ?? {})
  // A new form ends on the animated thank-you page unless the layout says otherwise (shared with the wizard).
  if (tool === 'forms_create') out.layout = withDefaultSuccessPage(out.layout)
  if (tool === 'workflows_update' && out.definition && typeof out.definition === 'object') {
    const def = { ...out.definition }
    delete def.is_active
    delete def.publish
    out.definition = def
  }
  return out
}

/**
 * Write tools a per-object grant opens without the role permission (the
 * MCP gate checks the grant on the object each call names —
 * lib/mcp/authz OBJECT_GRANT_TOOLS — and the services again): an Edit grant
 * on a workflow or form, being an app's editor.
 */
export const GRANT_DESIGN_TOOLS: Readonly<Record<string, DesignGrantKind>> = {
  workflows_update: 'workflow',
  workflows_layout: 'workflow',
  workflows_patch: 'workflow',
  forms_update: 'form',
  forms_patch: 'form',
  apps_apply_spec: 'app', apps_publish: 'app', apps_draft_discard: 'app', apps_version_restore: 'app',
}

/**
 * The designer tools this person's permissions allow (names) — and, with
 * `grants` (the kinds they hold an Edit grant on: designGrantKinds), the edit
 * tools for those items, so the Agent can do what they can in the app.
 */
export function allowedDesignerToolNames(permissions: ReadonlySet<string>, grants: ReadonlySet<DesignGrantKind> = new Set()): string[] {
  const has = (p: string | undefined) => Boolean(p) && holdsPermission(permissions, p!)
  return [...DESIGNER_READ_TOOLS, ...DESIGNER_WRITE_TOOLS].filter((name) => {
    if (!has(requiredToolPermission(name))) return Boolean(GRANT_DESIGN_TOOLS[name] && grants.has(GRANT_DESIGN_TOOLS[name]))
    // A new control is disabled right after it is created: that needs edit too.
    if (name === 'form_controls_create') return has('extensibility.edit')
    return true
  })
}

const WRITE_SET = new Set<string>(DESIGNER_WRITE_TOOLS)

/** Parameter descriptions longer than this are shortened in the tool list (the full text: workflow_node_reference). */
export const PARAM_DESCRIPTION_MAX = 320
/** Tool descriptions longer than this are shortened the same way. */
export const TOOL_DESCRIPTION_MAX = 700

function shorten(text: string, max: number, kind: string): string {
  if (text.length <= max) return text
  const cut = text.slice(0, max - 40)
  const at = Math.max(cut.lastIndexOf('; '), cut.lastIndexOf(', '), cut.lastIndexOf('. '))
  return `${(at > max / 2 ? cut.slice(0, at) : cut).trimEnd()} … (full reference: ${NODE_REFERENCE_TOOL} items ["${kind}"])`
}

/**
 * The tool list is resent on every call: long help texts (forms_create's
 * field / layout help alone is ~10k characters, twice with forms_update) are
 * shortened in it, with a pointer to workflow_node_reference, which returns
 * the full text for the item kind when the model is about to build one.
 */
export function trimSchema(schema: any, kind: string | null, max = PARAM_DESCRIPTION_MAX): any {
  if (!kind || !schema || typeof schema !== 'object') return schema
  if (Array.isArray(schema)) return schema.map((x) => trimSchema(x, kind, max))
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'description' && typeof v === 'string') out[k] = shorten(v, max, kind)
    else if (k === 'enum' || k === 'required') out[k] = v
    else out[k] = trimSchema(v, kind, max)
  }
  return out
}

/**
 * An update tool's array items take the same shape as its create tool's:
 * the item schemas are left out of the update tool (one copy in the tool
 * list, the create tool's; the full shape from workflow_node_reference).
 */
export function collapseUpdateItems(schema: any, createTool: string): any {
  if (!schema?.properties) return schema
  const props: Record<string, any> = {}
  for (const [k, v] of Object.entries<any>(schema.properties)) {
    props[k] = v?.type === 'array' && v.items && typeof v.items === 'object' && v.items.type === 'object' && v.items.properties
      ? { ...v, items: { type: 'object', description: `Same shape as ${k} in ${createTool}` } }
      : v
  }
  return { ...schema, properties: props }
}

/** The model-facing JSON Schema of an MCP tool, without the forbidden arguments. */
function schemaFor(name: string, inputSchema: any): Record<string, unknown> {
  const schema = JSON.parse(JSON.stringify(inputSchema ?? { type: 'object', properties: {} }))
  delete schema.$schema
  for (const key of FORBIDDEN_ARGS[name] ?? []) {
    if (schema.properties) delete schema.properties[key]
    if (Array.isArray(schema.required)) schema.required = schema.required.filter((r: string) => r !== key)
  }
  if (!schema.type) schema.type = 'object'
  if (!schema.properties) schema.properties = {}
  // Every list tool takes `query` (a name filter) for the Agent, whatever the MCP tool calls it.
  if (name.endsWith('_list') && !schema.properties.query) schema.properties.query = { type: 'string', description: 'Only items whose name contains this text' }
  // Reads summarise by default (compact-reads.ts); the full item on request.
  if (COMPACT_READ_TOOLS.has(name)) {
    schema.properties.detail = DETAIL_PARAM
    if (name.startsWith('workflows_get')) schema.properties.node_ids = NODE_IDS_PARAM
    if (OUTLINE_READ_TOOLS.has(name)) schema.properties.outline = OUTLINE_PARAM[name.startsWith('forms') ? 'form' : 'workflow']
  }
  return schema
}

/** Arguments only the Agent's wrapper understands (removed before the MCP call). */
const WRAPPER_ARGS = ['detail', 'node_ids', 'outline']

/** A list call's arguments for the MCP tool (`query` mapped to its own `search`, or applied afterwards). */
function listArgs(inputSchema: any, args: Record<string, any>): { args: Record<string, any>; filter: string | null } {
  const q = typeof args.query === 'string' && args.query.trim() ? args.query.trim() : null
  const props = inputSchema?.properties ?? {}
  if (!q || props.query) return { args, filter: null }
  const rest = { ...args }
  delete rest.query
  if (props.search) return { args: { ...rest, search: q }, filter: null }
  return { args: rest, filter: q }
}

/** The JSON payload of an MCP result (or { error }). */
export function mcpPayload(result: any): any {
  const text = Array.isArray(result?.content) ? result.content.map((c: any) => (c?.type === 'text' ? c.text : '')).join('') : ''
  if (result?.isError) return { error: text.replace(/^Error:\s*/, '') || 'The tool failed' }
  try { return text ? JSON.parse(text) : {} } catch { return { result: text } }
}

const KIND: Record<string, { kind: string; noun: string }> = {
  workflows: { kind: 'workflow', noun: 'workflow' },
  forms: { kind: 'form', noun: 'form' },
  data: { kind: 'data_table', noun: 'data table' },
  decision: { kind: 'decision_table', noun: 'decision table' },
  workflow: { kind: 'workflow_activity', noun: 'custom action' },
  form_controls: { kind: 'form_control', noun: 'form control' },
}

function kindOf(tool: string) {
  if (tool.startsWith('apps_')) return { kind: 'app', noun: 'app' }
  if (tool.startsWith('data_rows')) return { kind: 'data_rows', noun: 'row' }
  if (tool.startsWith('reports')) return { kind: 'report', noun: 'report' }
  if (tool.startsWith('agents')) return { kind: 'agent', noun: 'agent' }
  if (tool.startsWith('email_templates')) return { kind: 'email_template', noun: 'email template' }
  if (tool.startsWith('integrations') || tool.startsWith('connectors')) return { kind: 'integration', noun: 'connection' }
  if (tool.startsWith('form_controls')) return KIND.form_controls
  if (tool.startsWith('workflow_activities')) return KIND.workflow
  if (tool.startsWith('workflows')) return KIND.workflows
  if (tool.startsWith('forms')) return KIND.forms
  if (tool.startsWith('data_tables')) return KIND.data
  return KIND.decision
}

export function hrefFor(kind: string, id: string | null): string | null {
  if (!id) return null
  switch (kind) {
    case 'workflow': return `/automations/${id}`
    case 'form': return formDesignerHref(id)
    case 'data_table': case 'data_rows': return `/data/${id}`
    case 'decision_table': return `/automations/rules/${id}`
    case 'workflow_activity': return `/extensibility?action=${encodeURIComponent(id)}`
    case 'form_control': return '/extensibility'
    case 'report': return `/reports/${id}`
    case 'agent': return `/agents/${id}`
    case 'email_template': return '/automations/email-templates'
    case 'integration': return `/integrations/${id}`
    case 'app': return `/apps/${id}`
    default: return null
  }
}

/** The created / updated item's id and name from a write's payload. */
export function changedItem(tool: string, args: Record<string, any>, payload: any): { id: string | null; name: string | null } {
  const obj = payload?.report ?? payload?.agent ?? payload?.template ?? payload?.email_template ?? payload?.form ?? payload?.workflow ?? payload?.table ?? payload?.decision_table ?? payload?.workflow_activity ?? payload?.activity ?? payload?.form_control ?? payload?.control ?? payload
  const id = obj?.id ?? payload?.id ?? args.report_id ?? args.agent_id ?? args.template_id ?? args.form_id ?? args.workflow_id ?? args.table_id ?? args.decision_table_id ?? args.workflow_activity_id ?? args.form_control_id ?? payload?.table_id ?? null
  const name = obj?.name ?? args.name ?? null
  return { id: id ? String(id) : null, name: name ? String(name) : null }
}

const json = (v: unknown): any => {
  if (typeof v !== 'string') return v
  try { return JSON.parse(v) } catch { return undefined }
}
const list = (v: unknown): any[] => (Array.isArray(json(v)) ? json(v) : [])
const names = (items: any[], keyOf: (x: any) => string) => items.map(keyOf).filter(Boolean)
const quote = (xs: string[], max = 8) => xs.slice(0, max).map((x) => `“${x}”`).join(', ') + (xs.length > max ? ` and ${xs.length - max} more` : '')

/**
 * The confirmation card's lines: what a write creates or changes. For an
 * update the current item is read first (as the person) to show the
 * difference in fields / steps / columns / rules.
 */
/** A decision-table rule as one card line (conditions → outputs), for rule diffs. */
function ruleLine(rule: any, index: number): string {
  const conds = (Array.isArray(rule?.conditions) ? rule.conditions : []).map((c: any) => `${String(c?.inputKey ?? c?.input ?? '?')} ${String(c?.operator ?? 'equals').replace(/_/g, ' ')} ${c?.valueInputKey ? `[${c.valueInputKey}]` : JSON.stringify(c?.value ?? '')}`).join(' AND ')
  const outs = Object.entries(rule?.outputs ?? {}).map(([k, v]) => `${k} = ${JSON.stringify(v)}`).join(', ')
  return `${index + 1}. ${rule?.enabled === false ? '(off) ' : ''}${rule?.label ? `${String(rule.label)}: ` : ''}${conds ? `if ${conds}` : 'otherwise'} → ${outs || '(no outputs)'}`
}
const pretty = (v: unknown) => (v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v, null, 2))
export const LIVE_WRITE_PREFIX = 'Live at once:'

async function describeWrite(tool: string, args: Record<string, any>, read: (name: string, a: Record<string, any>) => Promise<any>): Promise<{ title: string; lines: string[]; warnings: string[]; preview?: ReturnType<typeof themeChangesPreview>; text_diffs?: CardTextDiff[]; danger?: boolean }> {
  const { noun } = kindOf(tool)
  const lines: string[] = []
  const warnings: string[] = []
  const diffs: CardTextDiff[] = []
  let danger = false
  const addDiff = (d: CardTextDiff | null) => { if (d) diffs.push(d) }
  let preview: ReturnType<typeof themeChangesPreview> | undefined
  const creating = tool.endsWith('_create')
  let current: any = null
  let currentName: string | null = null
  if (!creating) {
    const getter: Record<string, [string, Record<string, any>]> = {
      workflows_update: ['workflows_get_definition', { workflow_id: args.workflow_id }],
      workflows_layout: ['workflows_get_definition', { workflow_id: args.workflow_id }],
      workflows_patch: ['workflows_get_definition', { workflow_id: args.workflow_id }],
      forms_update: ['forms_get', { form_id: args.form_id, version: 'draft' }],
      forms_patch: ['forms_get', { form_id: args.form_id, version: 'draft' }],
      forms_publish: ['forms_get', { form_id: args.form_id }],
      data_tables_update_schema: ['data_tables_get', { table_id: args.table_id }],
      decision_tables_update: ['decision_tables_get', { decision_table_id: args.decision_table_id }],
      workflow_activities_update: ['workflow_activities_get', { workflow_activity_id: args.workflow_activity_id }],
      reports_update: ['reports_get', { report_id: args.report_id }],
      agents_update: ['agents_get', { agent_id: args.agent_id }],
      email_templates_update: ['email_templates_get', { email_template_id: args.email_template_id ?? args.template_id }],
      form_controls_update: ['form_controls_get', { form_control_id: args.form_control_id }],
    }
    const g = getter[tool]
    if (g) {
      const payload = await read(g[0], g[1])
      if (payload?.error) throw new Error(`Can't find that ${noun}: ${payload.error}`)
      current = payload?.report ?? payload?.agent ?? payload?.template ?? payload?.email_template ?? payload?.form ?? payload?.definition ?? payload?.workflow ?? payload?.table ?? payload?.decision_table ?? payload?.workflow_activity ?? payload?.activity ?? payload?.form_control ?? payload
      currentName = current?.name ? String(current.name) : null
    }
  }
  const title = tool === 'integrations_test' ? 'Test the connection' : tool === 'forms_publish' ? `Publish form${currentName ? ` “${currentName}”` : ''}` : creating ? `Create ${noun} “${String(args.name ?? 'Untitled')}”` : `Update ${noun}${currentName ? ` “${currentName}”` : ''}`
  if (!creating && args.name && args.name !== currentName) lines.push(`Rename to “${args.name}”`)

  const diff = (label: string, before: string[], after: string[]) => {
    const added = after.filter((x) => !before.includes(x))
    const removed = before.filter((x) => !after.includes(x))
    if (added.length) lines.push(`Add ${label}: ${quote(added)}`)
    if (removed.length) { lines.push(`Remove ${label}: ${quote(removed)}`); warnings.push(`Removes ${removed.length} ${label}`) }
    if (!added.length && !removed.length && after.length) lines.push(`Change ${label} (${after.length} in total)`)
  }

  switch (tool) {
    case 'workflows_create':
    case 'workflows_update': {
      const def = json(args.definition) ?? {}
      const nodes = list(args.nodes).length ? list(args.nodes) : list(def.nodes)
      const nodeName = (n: any) => String(n?.label ?? n?.data?.label ?? n?.type ?? n?.id ?? '')
      if (creating) {
        if (args.trigger_type) lines.push(`Trigger: ${args.trigger_type}`)
        if (nodes.length) lines.push(`${nodes.length} step${nodes.length === 1 ? '' : 's'}: ${quote(names(nodes, nodeName))}`)
      } else if (nodes.length) {
        diff('steps', names(list(current?.nodes), nodeName), names(nodes, nodeName))
        // Settings of steps that stay: which changed, and how.
        const before = new Map(list(current?.nodes).map((n: any) => [String(n?.id), n]))
        const changed = nodes.filter((n: any) => before.has(String(n?.id)) && JSON.stringify(before.get(String(n?.id))?.config ?? {}) !== JSON.stringify(n?.config ?? {}))
        if (changed.length) {
          lines.push(`Change the settings of ${quote(names(changed, nodeName))}`)
          addDiff(textDiff('Step settings', changed.map((n: any) => `${nodeName(n)}:\n${pretty(before.get(String(n?.id))?.config ?? {})}`).join('\n'), changed.map((n: any) => `${nodeName(n)}:\n${pretty(n?.config ?? {})}`).join('\n')))
        }
      }
      if (!creating && (args.trigger_type || def.trigger_type) && (args.trigger_type ?? def.trigger_type) !== current?.trigger_type) lines.push(`Change the trigger to ${args.trigger_type ?? def.trigger_type}`)
      lines.push(creating ? 'Saved as an inactive draft — nothing runs until you publish and turn it on' : 'Saved to the draft — runs keep using the published version until you publish')
      break
    }
    case 'workflows_layout':
    case 'workflows_patch': {
      // The change applied to the current draft here, as the server will (lib/workflow-patch): the card lists exactly what it does, and a bad op is an error before any card.
      const draft = { name: String(current?.name ?? ''), description: current?.description ?? null, trigger_type: String(current?.trigger_type ?? ''), nodes: list(current?.nodes), edges: list(current?.edges), swimlanes: list(current?.swimlanes) }
      try {
        if (tool === 'workflows_layout') {
          const laid = applyWorkflowLayout(draft, { ...args, positions: list(args.positions), sections: list(args.sections), swimlanes: list(args.swimlanes) })
          lines.push(...laid.summary.changes)
          lines.push(`${laid.summary.moved} of ${laid.summary.nodes} steps move — steps, settings and connections stay exactly as they are`)
        } else {
          const ops = list(args.ops)
          const patched = applyWorkflowPatch(draft, ops)
          lines.push(...patched.applied.slice(0, 12))
          if (patched.applied.length > 12) lines.push(`… and ${patched.applied.length - 12} more changes`)
          if (args.tidy) lines.push('Then tidy the layout')
          // Settings changes: before → after, per step.
          const before = new Map(draft.nodes.map((n: any) => [String(n?.id), n]))
          const changedSteps = patched.nodes.filter((n: any) => before.has(String(n?.id)) && JSON.stringify(before.get(String(n?.id))?.config ?? {}) !== JSON.stringify(n?.config ?? {}))
          if (changedSteps.length) addDiff(textDiff('Step settings', changedSteps.map((n: any) => `${n.label}:\n${pretty(before.get(String(n.id))?.config ?? {})}`).join('\n'), changedSteps.map((n: any) => `${n.label}:\n${pretty(n.config ?? {})}`).join('\n')))
          const removed = draft.nodes.length - patched.nodes.filter((n: any) => before.has(String(n?.id))).length
          if (removed > 0) warnings.push(`Removes ${removed} step${removed === 1 ? '' : 's'}`)
        }
      } catch (error) {
        throw new Error(`Can't apply that change: ${(error as Error).message}`)
      }
      lines.push('Saved to the draft — runs keep using the published version until you publish')
      break
    }
    case 'forms_patch': {
      try {
        const patched = applyFormPatch({ fields: list(current?.fields), layout: current?.layout ?? null, theme: current?.theme ?? { source: 'workspace' }, buttons: current?.buttons ?? null, header: current?.header ?? null }, list(args.ops))
        lines.push(...patched.applied.slice(0, 12))
        if (patched.applied.length > 12) lines.push(`… and ${patched.applied.length - 12} more changes`)
        if (patched.content.theme !== undefined) {
          const changes = themeChanges(current?.theme ?? { source: 'workspace' }, patched.content.theme, { form: true })
          if (changes.length) preview = themeChangesPreview(changes)
        }
      } catch (error) {
        throw new Error(`Can't apply that change: ${(error as Error).message}`)
      }
      if (args.save_to === 'draft') lines.push('Saved to the form’s draft — people keep seeing the published version until you publish it')
      else warnings.push('People filling this form see the new version (published workflows stay on theirs)')
      break
    }
    case 'forms_create':
    case 'forms_update': {
      const fieldName = (f: any) => String(f?.label ?? f?.key ?? '')
      if (args.fields !== undefined) {
        if (creating) lines.push(`${list(args.fields).length} field${list(args.fields).length === 1 ? '' : 's'}: ${quote(names(list(args.fields), fieldName))}`)
        else diff('fields', names(list(current?.fields), fieldName), names(list(args.fields), fieldName))
      }
      if (args.layout !== undefined && !creating) lines.push('Update the layout')
      if (creating) lines.push(hasAnimatedSuccessPage(json(args.layout)) ? 'Success page: animated thank-you (with the reference number)' : json(args.layout)?.submitted_page?.enabled === false ? 'No success page' : 'Success page: as set in the layout')
      if (args.buttons !== undefined) lines.push('Update the buttons')
      if (args.theme !== undefined) {
        // Theme: each changed setting before → after (colours get swatches on the card).
        const changes = themeChanges(creating ? { source: 'workspace' } : current?.theme ?? { source: 'workspace' }, json(args.theme), { form: true })
        const settings = changes.filter((c) => c.path !== 'theme')
        lines.push(changes.length ? `Theme: ${settings.length ? `${settings.length} setting${settings.length === 1 ? '' : 's'} (${quote(settings.map((c) => c.path), 6)})` : changes[0].after}` : 'Theme: no change')
        if (changes.length) preview = themeChangesPreview(changes)
      }
      if (!creating && args.save_to === 'draft') lines.push('Saved to the form’s draft — people keep seeing the published version until you publish it')
      else if (!creating) warnings.push('People filling this form see the new version (published workflows stay on theirs)')
      break
    }
    case 'forms_publish': {
      const compare = await read('forms_draft_compare', { form_id: args.form_id }).catch(() => null)
      const changes: string[] = Array.isArray(compare?.diff?.lines) ? compare.diff.lines : []
      if (compare && compare.has_draft === false) throw new Error('This form has no draft to publish')
      for (const line of changes.slice(0, 8)) lines.push(line)
      if (compare?.published_version) lines.push(`Becomes version ${Number(compare.published_version) + 1}`)
      if (args.note) lines.push(`Note: “${String(args.note).slice(0, 140)}”`)
      warnings.push('Everyone filling this form sees the new version at once (published workflows stay on theirs); draft reviewers lose access')
      break
    }
    case 'data_tables_create':
    case 'data_tables_update_schema': {
      const colName = (c: any) => String(c?.name ?? c?.key ?? '')
      if (creating) lines.push(`${list(args.columns).length} column${list(args.columns).length === 1 ? '' : 's'}: ${quote(names(list(args.columns), colName))}`)
      else diff('columns', names(list(current?.columns ?? current?.schema?.columns), colName), names(list(args.columns), colName))
      break
    }
    case 'decision_tables_create':
    case 'decision_tables_update': {
      if (args.inputs !== undefined) lines.push(`Inputs: ${quote(names(list(args.inputs), (x) => String(x?.label ?? x?.name ?? x?.key ?? '')))}`)
      if (args.outputs !== undefined) lines.push(`Outputs: ${quote(names(list(args.outputs), (x) => String(x?.label ?? x?.name ?? x?.key ?? '')))}`)
      if (args.rules !== undefined) {
        lines.push(`${list(args.rules).length} rule${list(args.rules).length === 1 ? '' : 's'}${creating ? '' : ` (was ${list(current?.rules).length})`}`)
        addDiff(textDiff('Rules', creating ? '' : list(current?.rules).map(ruleLine).join('\n'), list(args.rules).map(ruleLine).join('\n')))
      }
      if (!creating && args.inputs !== undefined) addDiff(textDiff('Inputs', pretty(current?.inputs ?? []), pretty(json(args.inputs) ?? [])))
      if (!creating && args.outputs !== undefined) addDiff(textDiff('Outputs', pretty(current?.outputs ?? []), pretty(json(args.outputs) ?? [])))
      if (!creating) {
        warnings.push(`${LIVE_WRITE_PREFIX} decision tables have no draft — workflows that call this table use the change on their next decision`)
        danger = true
      }
      break
    }
    case 'workflow_activities_create':
    case 'workflow_activities_update': {
      if (args.source_code !== undefined) {
        lines.push(`${creating ? 'Code' : 'Replace the code'} (${String(args.source_code).split('\n').length} lines)`)
        // The full code change: what will run, line by line.
        addDiff(textDiff('Code', creating ? '' : String(current?.source_code ?? ''), String(args.source_code)))
        const hosts = hostsOf(linksIn(String(args.source_code)))
        if (hosts.length) warnings.push(`The code mentions these hosts: ${quote(hosts, 10)}`)
      }
      if (args.manifest !== undefined) {
        lines.push('Inputs and outputs (manifest)')
        addDiff(textDiff('Manifest', creating ? '' : pretty(current?.manifest ?? {}), pretty(json(args.manifest) ?? {})))
      }
      if (creating) lines.push('Created as a draft for review')
      else if ((args.source_code !== undefined || args.manifest !== undefined) && current?.status === 'active' && current?.enabled !== false) {
        // Custom actions have no separate draft: the row IS the live code (unless a workflow pins a version).
        warnings.push(`${LIVE_WRITE_PREFIX} this action is active — every workflow that uses it runs the new code from its next run, with the action's approved hosts, data grants and secrets`)
        danger = true
      }
      break
    }
    case 'form_controls_create': {
      const manifest = json(args.manifest) ?? {}
      lines.push(`Control <${String(manifest.tag ?? '?')}> “${String(manifest.name ?? manifest.tag ?? 'Untitled')}”`)
      lines.push('Created disabled — an admin reviews and enables it in Extensibility')
      break
    }
    case 'form_controls_update':
      if (args.description !== undefined) lines.push('Update the description')
      break
    case 'reports_create':
    case 'reports_update': {
      const cfg = json(args.config) ?? {}
      if (cfg.source || cfg.data_source) lines.push(`Source: ${String(cfg.source ?? cfg.data_source)}`)
      if (Array.isArray(cfg.columns)) lines.push(`${cfg.columns.length} column${cfg.columns.length === 1 ? '' : 's'}`)
      if (Array.isArray(cfg.filters) && cfg.filters.length) lines.push(`${cfg.filters.length} filter${cfg.filters.length === 1 ? '' : 's'}`)
      if (cfg.group_by || cfg.groupBy) lines.push(`Grouped by ${String(cfg.group_by ?? cfg.groupBy)}`)
      const charts = list(cfg.charts)
      if (charts.length) {
        const before = names(list(json(current?.config)?.charts ?? current?.config?.charts), (c) => String(c?.title ?? c?.type ?? ''))
        const after = names(charts, (c) => String(c?.title ?? `${c?.type ?? 'chart'}${c?.x ? ` by ${c.x}` : ''}`))
        if (creating) lines.push(`Charts: ${quote(after)}`); else diff('charts', before, after)
      }
      if (args.is_shared === true) warnings.push('Shares the report with everyone who can see reports')
      break
    }
    case 'agents_create':
    case 'agents_update': {
      // Never grant access silently: every grant and powerful tool is listed on the card.
      if (args.system_prompt !== undefined || args.task !== undefined || args.role !== undefined) lines.push(`${creating ? 'Instructions' : 'New instructions'}: “${String(args.system_prompt ?? args.task ?? args.role ?? '').replace(/\s+/g, ' ').slice(0, 140)}${String(args.system_prompt ?? args.task ?? '').length > 140 ? '…' : ''}”`)
      // The full instructions, not a preview: anything appended past the first lines is visible.
      for (const [key, label] of [['system_prompt', 'Instructions'], ['role', 'Role'], ['task', 'Task'], ['boundaries', 'Boundaries']] as const) {
        if (args[key] !== undefined) addDiff(textDiff(label, creating ? '' : String(current?.[key] ?? ''), String(args[key] ?? '')))
      }
      if (!creating && current?.is_active === true && ['system_prompt', 'role', 'task', 'boundaries', 'tools', 'output_config', 'model', 'integration_id'].some((k) => args[k] !== undefined)) {
        warnings.push(`${LIVE_WRITE_PREFIX} this agent is active — direct runs use the change at once (published workflows stay on the agent version they pinned)`)
        danger = true
      }
      if (args.model) lines.push(`Model: ${args.model}`)
      if (args.integration_id) lines.push('Uses the chosen AI provider connection')
      const tools = list(args.tools).map((t: any) => String(t?.name ?? t?.id ?? t))
      if (tools.length) lines.push(`Tools: ${quote(tools, 12)}`)
      const risky = tools.filter((t) => /http_|delete|complete_|redirect|escalate|start_workflow|respond_to_task|download/.test(t))
      if (risky.length) warnings.push(`Powerful tools: ${quote(risky, 12)} — the agent can act with them when it runs`)
      const oc = json(args.output_config) ?? {}
      const grants = list(oc?.data_access?.grants)
      if (grants.length) warnings.push(`Data access: ${grants.map((g: any) => `${['read', 'insert', 'update', 'delete'].filter((k) => g?.[k]).join('/') || 'no operations'} on table ${String(g?.table_id ?? '?').slice(0, 8)}…`).join('; ')}`)
      if (oc?.data_access?.mode === 'all') warnings.push('Data access to ALL tables')
      if (oc?.task_access) warnings.push('Task access (can act on tasks)')
      if (oc?.workflow_access) warnings.push('Workflow access (can start workflows)')
      if (list(oc?.egress?.allowed_hosts).length) warnings.push(`Can call: ${quote(list(oc.egress.allowed_hosts).map(String))}`)
      if (oc?.document_access) lines.push('Document tools')
      if (creating) lines.push('Created inactive — test it in the playground, then turn it on')
      break
    }
    case 'email_templates_create':
    case 'email_templates_update': {
      if (args.subject !== undefined) lines.push(`Subject: “${String(args.subject).slice(0, 120)}”${!creating && current?.subject !== undefined && current.subject !== args.subject ? ` (was “${String(current.subject).slice(0, 120)}”)` : ''}`)
      if (args.html_body !== undefined || args.text_body !== undefined) lines.push(`${creating ? 'Body' : 'New body'} (${String(args.html_body ?? args.text_body).replace(/<[^>]+>/g, ' ').trim().split(/\s+/).length} words)`)
      // The whole body change, links included.
      if (args.html_body !== undefined) addDiff(textDiff('HTML body', creating ? '' : String(current?.html_body ?? ''), String(args.html_body)))
      if (args.text_body !== undefined) addDiff(textDiff('Text body', creating ? '' : String(current?.text_body ?? ''), String(args.text_body)))
      const body = `${args.subject ?? ''}\n${args.html_body ?? ''}\n${args.text_body ?? ''}`
      const before = creating ? '' : `${current?.subject ?? ''}\n${current?.html_body ?? ''}\n${current?.text_body ?? ''}`
      const added = newLinks(before, body)
      if (added.length) warnings.push(`New links: ${added.slice(0, 10).map((l) => l.length > 120 ? `${l.slice(0, 120)}…` : l).join(', ')}${added.length > 10 ? ` and ${added.length - 10} more` : ''}`)
      if (!creating) {
        warnings.push(`${LIVE_WRITE_PREFIX} workflows using this template send the new version from their next email`)
        danger = true
      }
      break
    }
    case 'integrations_test':
      lines.push('Makes a live test call with the saved credentials (nothing is changed)')
      break
  }
  // What the edit removes that others use (removal-checks.ts): whole-layout replacement, fields / columns in use.
  if (!creating) { const removal = await removalChecks(tool, args, current, read); lines.push(...removal.lines); warnings.push(...removal.warnings) }
  if (!lines.length) lines.push(creating ? `Create the ${noun}` : `Update the ${noun}`)
  return { title, lines, warnings, ...(preview ? { preview } : {}), ...(diffs.length ? { text_diffs: diffs } : {}), ...(danger ? { danger: true } : {}) }
}

/* ── Data rows: previews on the confirmation card ── */

/** Rows shown on a card. */
export const ROW_PREVIEW = 10
/** Deletes of more rows than this need the count typed to confirm. */
export const TYPED_DELETE_THRESHOLD = 25

const cell = (v: unknown): string => {
  if (v === null || v === undefined) return ''
  if (typeof v === 'object') { try { return JSON.stringify(v).slice(0, 80) } catch { return '…' } }
  return String(v).slice(0, 80)
}

function tableColumns(table: any): Array<{ key: string; name: string; secret: boolean }> {
  const cols = list(table?.columns ?? table?.schema?.columns)
  return cols.filter((c: any) => c && (c.key || c.name)).map((c: any) => ({ key: String(c.key ?? c.name), name: String(c.name ?? c.key), secret: c.type === 'secret' || c.secret === true || c.redacted === true }))
}

function previewOf(columns: Array<{ key: string; name: string; secret: boolean }>, rows: Array<Record<string, any>>, total: number, caption?: string) {
  const used = columns.filter((c) => rows.some((r) => r[c.key] !== undefined || r[c.name] !== undefined)).slice(0, 8)
  const cols = used.length ? used : columns.slice(0, 8)
  return {
    columns: cols.map((c) => c.name),
    rows: rows.slice(0, ROW_PREVIEW).map((r) => cols.map((c) => (c.secret ? '••••' : cell(r[c.key] ?? r[c.name])))),
    total,
    ...(caption ? { caption } : {}),
  }
}

/** The card for a row write: a table preview of what is created / changed / deleted. */
export async function describeRowWrite(tool: string, args: Record<string, any>, read: (name: string, a: Record<string, any>) => Promise<any>) {
  const tablePayload = await read('data_tables_get', { table_id: args.table_id })
  if (tablePayload?.error) throw new Error(`Can't find that table: ${tablePayload.error}`)
  const table = tablePayload?.table ?? tablePayload
  const tableName = String(table?.name ?? args.table_id)
  const columns = tableColumns(table)
  const triggers = 'Workflows triggered by row changes on this table run for each row, as usual.'
  const matched = async (): Promise<any[]> => {
    const ids: string[] = Array.isArray(args.row_ids) ? args.row_ids.map(String) : []
    if (ids.length) {
      const rows = await Promise.all(ids.slice(0, 200).map((id) => read('data_rows_get', { table_id: table?.id ?? args.table_id, row_id: id })))
      return rows.map((r) => r?.row).filter(Boolean)
    }
    if (!Array.isArray(args.filters) || !args.filters.length) throw new Error('Say which rows: row_ids or filters')
    const max = Math.min(Math.max(1, Math.floor(Number(args.max_rows) || 50)), 200)
    const res = await read('data_rows_query', { table_id: table?.id ?? args.table_id, filters: args.filters, limit: max + 1 })
    if (res?.error) throw new Error(res.error)
    const rows = list(res?.rows)
    if (rows.length > max || Number(res?.total_matches) > max) throw new Error(`More than ${max} rows match — narrow the filters (or raise max_rows, at most 200)`)
    if (res?.truncated) throw new Error('The table is too large to filter in one call — pass row_ids')
    return rows
  }
  const rowData = (r: any) => ({ id: r?.id, ...(r?.data ?? {}) })
  if (tool === 'data_rows_import') {
    // The card is the dry run: what the import would do, row errors included.
    const plan = await read('data_rows_import', { ...args, table_id: table?.id ?? args.table_id, dry_run: true })
    if (plan?.error) throw new Error(plan.error)
    const c = plan?.counts ?? {}
    const errors: any[] = list(plan?.errors)
    const errorLine = errors.slice(0, 5).map((e) => `row ${e.row} ${e.column}: ${e.reason}`).join('; ')
    if (c.invalid && !args.skip_invalid) throw new Error(`${c.invalid} of ${c.rows} rows have errors (${errorLine}${errors.length > 5 ? '; …' : ''}). Fix the data, or pass skip_invalid: true to import the ${c.valid} valid rows only.`)
    if (!c.valid) throw new Error('No valid rows to import')
    const mode = String(plan?.mode ?? args.mode ?? 'insert')
    const mapped = Object.entries(plan?.mapping ?? {}).filter(([, key]) => key)
    const warnings = [
      ...(plan?.fire_triggers === false ? [] : [triggers]),
      ...(c.invalid ? [`${c.invalid} row${c.invalid === 1 ? '' : 's'} with errors will be skipped: ${errorLine}`] : []),
      ...(mode === 'replace' ? ['Every existing row of this table is deleted first.'] : []),
    ]
    return {
      title: `${mode === 'replace' ? 'Replace all rows of' : mode === 'upsert' ? 'Import (update or add) into' : 'Import into'} “${tableName}”: ${c.valid} row${c.valid === 1 ? '' : 's'}`,
      lines: [
        `${c.rows} row${c.rows === 1 ? '' : 's'} read, ${c.valid} valid${c.invalid ? `, ${c.invalid} with errors` : ''}`,
        `Columns: ${mapped.map(([header, key]) => header === key ? header : `${header} → ${key}`).join(', ').slice(0, 300)}`,
        ...(mode === 'upsert' ? [`Rows matching on “${plan?.key_column}” are updated, the rest added`] : []),
      ],
      warnings,
      preview: previewOf(columns, list(plan?.preview), c.valid, 'First rows as they will be stored'),
      ...(mode === 'replace' ? { danger: true, confirm_label: `Replace all rows`, typed_confirm: `replace ${tableName}` } : {}),
    }
  }
  if (tool === 'data_rows_create') {
    const rows = list(args.rows)
    if (!rows.length) throw new Error('No rows to add')
    if (rows.length > 200) throw new Error('At most 200 rows per call — split it')
    return {
      title: `Add ${rows.length} row${rows.length === 1 ? '' : 's'} to “${tableName}”`,
      lines: [`${rows.length} new row${rows.length === 1 ? '' : 's'}${rows.length > ROW_PREVIEW ? ` (first ${ROW_PREVIEW} shown)` : ''}`],
      warnings: [triggers],
      preview: previewOf(columns, rows, rows.length),
    }
  }
  const rows = await matched()
  if (!rows.length) throw new Error('No rows match — nothing to change')
  if (tool === 'data_rows_update') {
    const data = json(args.data) ?? {}
    const keys = Object.keys(data)
    const changed = columns.filter((c) => keys.includes(c.key) || keys.includes(c.name))
    const sample = rows.slice(0, ROW_PREVIEW).map(rowData)
    const preview = {
      columns: ['Row', ...changed.slice(0, 4).flatMap((c) => [`${c.name} (before)`, `${c.name} (after)`])],
      rows: sample.map((r: any) => [cell(r.id).slice(0, 8), ...changed.slice(0, 4).flatMap((c) => c.secret ? ['••••', '••••'] : [cell(r[c.key] ?? r[c.name]), cell(data[c.key] ?? data[c.name])])]),
      total: rows.length,
      caption: 'Before → after for a sample of the matched rows',
    }
    return {
      title: `Update ${rows.length} row${rows.length === 1 ? '' : 's'} in “${tableName}”`,
      lines: [`Set ${quote(changed.map((c) => c.name).length ? changed.map((c) => c.name) : keys)} on ${rows.length} row${rows.length === 1 ? '' : 's'}`],
      warnings: [triggers],
      preview,
    }
  }
  // data_rows_bulk_delete
  const n = rows.length
  return {
    title: `Delete ${n} row${n === 1 ? '' : 's'} from “${tableName}”`,
    lines: [`These ${n} row${n === 1 ? '' : 's'} will be deleted`],
    warnings: ['Deleted rows cannot be restored from here.', triggers],
    preview: previewOf(columns, rows.map(rowData), n, 'Rows to delete'),
    danger: true,
    confirm_label: `Delete ${n} row${n === 1 ? '' : 's'}`,
    ...(n > TYPED_DELETE_THRESHOLD ? { typed_confirm: `delete ${n}` } : {}),
    // The delete runs on exactly these ids (not the filter again), so the card is what happens.
    resolved_row_ids: rows.map((r: any) => String(r.id)),
  }
}

/* ── Compact list results (so a long list never cuts off the item being looked for) ── */

const LIST_KEYS = ['tables', 'workflows', 'forms', 'decision_tables', 'activities', 'workflow_activities', 'controls', 'form_controls', 'items', 'data']

/** A list tool's payload with each item reduced to id / name / a few facts. */
export function compactListPayload(payload: any): any {
  if (!payload || typeof payload !== 'object' || payload.error) return payload
  const key = LIST_KEYS.find((k) => Array.isArray(payload[k]))
  const items = key ? payload[key] : Array.isArray(payload) ? payload : null
  if (!items) return payload
  const compact = items.map((it: any) => {
    const out: Record<string, unknown> = { id: it?.id, name: it?.name ?? it?.title ?? it?.label }
    if (it?.slug) out.system_name = it.slug
    if (it?.system_name) out.system_name = it.system_name
    if (Array.isArray(it?.columns)) out.columns = it.columns.length
    if (Array.isArray(it?.fields)) out.fields = it.fields.length
    if (it?.status) out.status = it.status
    if (typeof it?.is_active === 'boolean') out.is_active = it.is_active
    if (it?.trigger_type) out.trigger_type = it.trigger_type
    if (it?.version !== undefined) out.version = it.version
    return out
  })
  return { ...(Array.isArray(payload) ? {} : payload), [key ?? 'items']: compact, count: compact.length, note: 'Compact list (id, name, counts). Use the get tool with an id for details; pass query to filter by name.' }
}

/**
 * Deferred tool groups: tools rarely needed to build a process stay out of
 * the tool list (resent on every call) until load_tools offers them, the
 * conversation already used one of them, or the builder open on screen is
 * their area.
 */
export const TOOL_GROUPS: Record<string, { label: string; match: RegExp; areas: string[] }> = {
  rows: { label: 'data rows: add (incl. sample data), query, update and delete rows', match: /^data_rows_/, areas: ['data'] },
  extensibility: { label: 'custom workflow actions and custom form controls', match: /^(workflow_activities_|form_controls_)/, areas: ['extensibility'] },
  email: { label: 'email templates', match: /^email_templates_/, areas: ['email_template'] },
  agents: { label: 'AI agents', match: /^agents_/, areas: ['agent'] },
  integrations: { label: 'integrations and connectors (and testing a connection)', match: /^(integrations_|connectors_)/, areas: ['integration'] },
  reports: { label: 'report previews and report sources', match: /^reports_(preview|sources_list|source_get)$/, areas: ['report'] },
  edits: { label: 'tidy workflows; edit big workflows / form design in small steps', match: /^(workflows_layout|workflows_patch|forms_patch)$/, areas: ['workflow', 'form'] },
  apps: { label: 'apps: build or change a whole app in one confirmed step (pages, widgets, buttons, filters, menu, rules, audience), find objects to show, access checks and grants, packaging', match: /^apps_/, areas: ['app'] },
}

export const LOAD_TOOLS = 'load_tools'

export function toolGroupOf(name: string): string | null {
  for (const [group, g] of Object.entries(TOOL_GROUPS)) if (g.match.test(name)) return group
  return null
}

function loadToolsTool(groups: string[]): AssistantToolDef {
  return {
    name: LOAD_TOOLS,
    requires: { none: 'offers more of the tools the person already has' },
    description: `Offer more tools from the next step on. Groups: ${groups.map((g) => `${g} (${TOOL_GROUPS[g].label})`).join('; ')}. Load a group only when the request needs it.`,
    parameters: { type: 'object', properties: { groups: { type: 'array', items: { type: 'string', enum: groups } } }, required: ['groups'] },
    mode: 'read',
    label: () => 'Loading more tools',
    run: async (args) => {
      const wanted = (Array.isArray(args.groups) ? args.groups : [args.groups]).map(String).filter((g: string) => groups.includes(g))
      if (!wanted.length) return { result: { error: `Unknown group — one of ${groups.join(', ')}` }, ok: false }
      return { result: { loaded: wanted, note: 'These tools are offered from your next step.' }, activateGroups: wanted }
    },
  }
}

export interface DesignerToolsParams {
  /** The person's MCP-bound tool server (createMcpServer with a user context). */
  server: McpToolServer
  permissions: ReadonlySet<string>
  /** The kinds of item the person edits through a grant alone (designGrantKinds): their edit tools are offered. */
  grants?: ReadonlySet<DesignGrantKind>
  /** The builder open on screen (its area's tool group is offered from the start). */
  area?: string | null
  /** Test seam: offer every tool from the start (no deferred groups). */
  allTools?: boolean
  /**
   * Sharing to the community gallery as the person (lib/services/gallery-community
   * submitCommunityPackage), when this instance accepts submissions — absent: no share tool.
   */
  galleryShare?: SolutionPackageDeps['share']
  /** The person's service context: the build report's test runs, the "Not live yet" tools (go-live.ts). */
  svc?: ServiceContext
  /** Test seam: the workflow self-check (lib/assistants/workflow-check). */
  checkWorkflow?: (args: Record<string, any>, read: (name: string, a: Record<string, any>) => Promise<any>) => string[] | Promise<string[]>
}

/**
 * The form a forms_create / forms_update would store (an update's missing
 * fields or layout read from the form's draft), self-checked; null when the
 * write changes neither.
 */
async function formWriteCheck(tool: string, args: Record<string, any>, read: (name: string, a: Record<string, any>) => Promise<any>): Promise<ReturnType<typeof formSelfCheck> | null> {
  let fields = json(args.fields)
  let layout = args.layout !== undefined ? json(args.layout) : undefined
  if (fields === undefined && layout === undefined) return null
  if (tool === 'forms_update' && (fields === undefined || layout === undefined)) {
    const payload = await read('forms_get', { form_id: args.form_id, version: 'draft' }).catch(() => null)
    const form = payload?.form ?? payload
    if (fields === undefined) fields = form?.fields
    if (layout === undefined) layout = form?.layout
  }
  return Array.isArray(fields) ? formSelfCheck(fields, layout ?? null) : null
}

/** Thrown by a workflow write's card when the self-check wants one correction round first. */
export const SELF_CHECK_PREFIX = 'Self-check before showing this to the person'

/**
 * The self-check: the local checks (with the linked forms read as the person,
 * so form / task field references are checked) plus the platform's integrity
 * check through workflows_validate (lib/workflow-integrity.ts with the
 * workspace's catalog: flow, ids, columns, types, assignees). An update that
 * sends nodes but not edges is checked against the saved edges.
 */
const defaultWorkflowCheck = async (args: Record<string, any>, read: (name: string, a: Record<string, any>) => Promise<any>): Promise<string[]> => {
  let draft = draftFromArgs(args)
  if (!draft) return []
  const def = json(args.definition) ?? {}
  const sentEdges = args.edges !== undefined || def.edges !== undefined
  if (args.workflow_id && (!sentEdges || (!args.trigger_type && !def.trigger_type))) {
    const saved = await read('workflows_get_definition', { workflow_id: args.workflow_id }).catch(() => null)
    const d = saved?.definition ?? saved
    if (d && !saved?.error) draft = { ...draft, edges: sentEdges ? draft.edges : (Array.isArray(d.edges) ? d.edges : []), triggerType: args.trigger_type ?? def.trigger_type ?? d.trigger_type ?? draft.triggerType, triggerConfig: args.trigger_config ?? def.trigger_config ?? d.trigger_config ?? draft.triggerConfig }
  }
  const formIds = [...new Set((draft.nodes as any[]).map((n) => n?.config?.form_id).filter((id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)))].slice(0, 10)
  const linkedForms: Record<string, any> = {}
  await Promise.all(formIds.map(async (id) => {
    const payload = await read('forms_get', { form_id: id }).catch(() => null)
    const form = payload?.form ?? payload
    if (form && !payload?.error) linkedForms[id] = { fields: form.fields, layout: form.layout, version: form.version, name: form.name }
  }))
  const local = workflowWarnings({ ...draft, linkedForms })
  const server = await read('workflows_validate', {
    nodes: JSON.stringify(draft.nodes), edges: JSON.stringify(draft.edges ?? []), trigger_type: draft.triggerType ?? undefined,
    trigger_config: JSON.stringify(draft.triggerConfig ?? {}), user_variables: JSON.stringify(draft.rawUserVariables ?? []),
  }).catch(() => null)
  const remote = Array.isArray(server?.warnings) ? (server.warnings as WiringWarning[]).filter((w) => w.severity !== 'info').map(formatIntegrityWarning) : []
  const all = [...new Set([...remote, ...local])]
  return [...all.filter((w) => w.startsWith(BLOCKING_PREFIX)), ...all.filter((w) => !w.startsWith(BLOCKING_PREFIX))].slice(0, 30)
}

/** Correction rounds a workflow write gets while its warning count keeps falling (blocking problems: always). */
export const MAX_SELF_CHECK_ROUNDS = 3

export function designerTools({ server, permissions, grants = new Set(), area = null, allTools = false, checkWorkflow = defaultWorkflowCheck, galleryShare, svc }: DesignerToolsParams): AssistantToolDef[] {
  const catalog = getMcpToolCatalog()
  const byName = new Map(catalog.tools.map((t) => [t.name, t]))
  const call = async (name: string, rawArgs: Record<string, any>) => {
    const handler = server.getHandler(name)
    const validator = catalog.inputSchemas.get(name)
    if (!handler || !validator) return { error: `Tool ${name} is not available` }
    const parsed = await (validator as any).safeParseAsync(rawArgs)
    if (!parsed.success) return { error: `Invalid arguments for ${name}: ${String(parsed.error?.message ?? parsed.error).slice(0, 500)}` }
    try {
      return mcpPayload(await handler(parsed.data))
    } catch (error) {
      return { error: (error as Error)?.message || 'The tool failed' }
    }
  }
  const read = (name: string, a: Record<string, any>) => call(name, a)
  const pinnedRows = new Map<string, string[]>()
  // One automatic correction round per workflow write (per request), then the card shows what is left.
  const selfChecked = new Set<string>()
  // Workflow writes: the last check's warning count and the rounds so far, per workflow (per request).
  const workflowRounds = new Map<string, { count: number; rounds: number }>()
  // Failed theme checks per tool (theme-reference.ts): an invalid theme never reaches a card.
  const themeFails = new Map<string, number>()

  const allowed = allowedDesignerToolNames(permissions, grants)
  // The solution builder: for people who can create at least one kind of item.
  const createTools = new Set([...allowed, ...(holdsPermission(permissions, requiredToolPermission('reports_create') ?? 'reports.create') ? ['reports_create'] : [])].filter((n) => Object.values(CREATE_TOOL).includes(n)))
  // Packaging a solution (solution-package.ts): the package tools' own permissions.
  const holds = (tool: string) => { const p = requiredToolPermission(tool); return Boolean(p) && holdsPermission(permissions, p!) }
  const packaging: PackagingAccess = { manage: holds('packages_create') && holds('packages_build'), install: holds('packages_install'), share: false }
  packaging.share = packaging.manage && Boolean(galleryShare)
  // Each plan item is checked against its create tool's input schema before the card.
  const validate = async (tool: string, args: Record<string, any>): Promise<string | null> => {
    const validator = catalog.inputSchemas.get(tool)
    if (!validator) return null
    const parsed = await (validator as any).safeParseAsync(args)
    return parsed.success ? null : `invalid ${tool} arguments: ${String(parsed.error?.issues?.slice(0, 4).map((i: any) => `${(i.path ?? []).join('.') || 'args'}: ${i.message}`).join('; ') ?? parsed.error).slice(0, 400)}`
  }
  // The build report (build-report.ts): every created item read back and checked on its saved version.
  const report = (items: BuiltItem[], sent: Record<string, Record<string, any>> = {}, tests = true) => buildReport(items, {
    read,
    ...(svc && tests && holdsPermission(permissions, 'workflows.edit') ? { testRun: (id: string) => agentTestRun(svc, id) } : {}),
    ...(svc ? { trySubmit: (id: string) => dryRunFormSubmission(svc, id, null) } : {}),
    ...(svc && holdsPermission(permissions, 'team.change_roles') ? { formGrants: async (id: string) => { const r = await read('object_permissions_list', { object_type: 'form', object_id: id }); return r?.error ? Promise.reject(new Error(r.error)) : (Array.isArray(r?.permissions) ? r.permissions.length : Array.isArray(r) ? r.length : 0) } } : {}),
  }, sent)
  const planTools = createTools.size ? buildPlanTools({ call, allowedTools: createTools, draftOnly: draftOnlyArgs, validate, packaging, report }) : []
  if (createTools.size && packaging.manage) {
    planTools.push(packageSolutionTool({ call, access: packaging }))
    planTools.push(packageItemsTool({ call, access: packaging }))
    const share = shareToGalleryTool({ call, access: packaging, share: galleryShare })
    if (share) planTools.push(share)
  }
  // The build reference: for anyone who can see workflows or build something.
  const canReference = allowed.includes('workflows_catalog') || createTools.size > 0
  const referenceTools = canReference ? [nodeReferenceTool({
    itemSchema: (tool) => {
      const def = byName.get(tool)
      if (!def || !(allowed.includes(tool) || createTools.has(tool))) return null
      const description = String(def.description ?? tool)
      // Cut to size, and said so (the arguments below are complete).
      return { description: description.length > 6_000 ? `${description.slice(0, 6_000)} … [TRUNCATED: ${description.length - 6_000} more characters of the description; the arguments are complete]` : description, parameters: schemaFor(tool, def.inputSchema) }
    },
  })] : []
  // The theme reference: for people who can create or change forms.
  if (allowed.includes('forms_update') || allowed.includes('forms_create') || allowed.includes('forms_patch')) referenceTools.push(themeReferenceTool())

  const out: AssistantToolDef[] = [...allowed.flatMap((name): AssistantToolDef[] => {
    const def = byName.get(name)
    if (!def) return []
    const write = WRITE_SET.has(name)
    const { kind, noun } = kindOf(name)
    const refKind = canReference ? referenceKindOf(name) : null
    return [{
      name,
      // The MCP tool's own permission (lib/mcp/authz — its gate checks it again), or the item's grant.
      requires: { anyOf: [requiredToolPermission(name) ?? 'settings.edit'], ...(GRANT_DESIGN_TOOLS[name] ? { grant: GRANT_DESIGN_TOOLS[name] } : {}) },
      description: refKind ? shorten(String(def.description ?? name), TOOL_DESCRIPTION_MAX, refKind) : String(def.description ?? name),
      parameters: trimSchema(refKind && /_update(_schema)?$/.test(name) && byName.has(ITEM_REFERENCE[refKind]) ? collapseUpdateItems(schemaFor(name, def.inputSchema), ITEM_REFERENCE[refKind]) : schemaFor(name, def.inputSchema), refKind),
      mode: write ? 'write' : 'read',
      ...(name === 'apps_spec_reference' || name === 'apps_rule_types' ? { maxResultChars: 40_000 } : name.endsWith('_list') ? { maxResultChars: 12_000 } : COMPACT_READ_TOOLS.has(name) ? { maxResultChars: 30_000 } : {}),
      label: (args) => (write
        ? name === 'apps_apply_spec' ? (args.app_id ? 'Updating the app' : `Building the app${args.app?.name ? ` “${String(args.app.name).slice(0, 60)}”` : ''}`)
          : name === 'apps_access_grant' ? 'Granting access' : name === 'apps_package' ? 'Packaging the app'
          : name === 'apps_publish' ? 'Publishing the app' : name === 'apps_draft_discard' ? 'Discarding the draft' : name === 'apps_version_restore' ? `Restoring version ${String(args.version ?? '')}`
          : name === 'data_rows_create' ? `Adding ${Array.isArray(args.rows) ? args.rows.length : ''} rows`.replace('  ', ' ')
          : name === 'data_rows_update' ? 'Updating rows' : name === 'data_rows_bulk_delete' ? 'Deleting rows' : name === 'data_rows_import' ? 'Importing rows'
          : `${name.endsWith('_create') ? 'Creating' : 'Updating'} the ${noun}${args.name ? ` “${String(args.name).slice(0, 60)}”` : ''}`
        : name === 'apps_spec_reference' ? 'Reading the app builder guide'
        : name === 'apps_search' ? `Finding ${String(args.kind ?? 'object').replace('table', 'data table')}s`
        : name === 'apps_plan' ? 'Checking the app plan'
        : name === 'apps_access_check' ? 'Checking who can use the app'
        : name === 'apps_compare' ? 'Comparing app versions' : name === 'apps_versions' ? 'Reading the version history'
        : name === 'workflows_catalog' ? 'Reading the step catalog'
        : name === 'data_rows_query' ? 'Reading rows'
        : name.endsWith('_list') ? `Looking up ${noun}s`
        : name.endsWith('_test') ? `Testing the ${noun}`
        : name.endsWith('_preflight') || name.endsWith('_accessibility') ? `Checking the ${noun}`
        : `Reading the ${noun}`),
      confirm: write ? async (args) => {
        const safe = draftOnlyArgs(name, args)
        if (APP_WRITE_TOOLS.has(name)) return describeAppWrite(name, safe, read)
        if (name === 'form_controls_create') {
          const manifest = json(safe.manifest)
          if (!safe.module || !manifest?.tag) throw new Error('Send the control as `module` (ES module source) and `manifest` (with a tag)')
          const existing = await read('form_controls_get', { form_control_id: String(manifest.tag) })
          if (existing && !existing.error) throw new Error(`A control <${manifest.tag}> already exists — new versions of an existing control are added in Extensibility`)
        }
        if (name.startsWith('data_rows_')) {
          const card = await describeRowWrite(name, safe, read)
          // A filtered delete runs on exactly the rows the card showed.
          if (name === 'data_rows_bulk_delete' && (card as any).resolved_row_ids) {
            pinnedRows.set(JSON.stringify(args), (card as any).resolved_row_ids)
            delete (card as any).resolved_row_ids
          }
          return card
        }
        if (name === 'workflows_create' || name === 'workflows_update') {
          const warnings = await checkWorkflow(safe, read)
          const key = `${name}:${String(safe.workflow_id ?? safe.name ?? '')}`
          const blocking = warnings.filter((w) => w.startsWith(BLOCKING_PREFIX))
          const last = workflowRounds.get(key)
          // Blocking problems never reach a card; the rest get rounds while the count keeps falling.
          const again = blocking.length > 0 || (warnings.length > 0 && (!last || (warnings.length < last.count && last.rounds < MAX_SELF_CHECK_ROUNDS)))
          if (again) {
            workflowRounds.set(key, { count: warnings.length, rounds: (last?.rounds ?? 0) + 1 })
            throw new Error(`${SELF_CHECK_PREFIX}: ${warnings.length} issue${warnings.length === 1 ? '' : 's'}${blocking.length ? ` (${blocking.length} BLOCKING: it cannot work as sent — fix ${blocking.length === 1 ? 'it' : 'them'}, or tell the person what is missing instead of saving)` : ''} — fix them (see the wiring guide) and call ${name} again with the corrected workflow; if a non-blocking one is intended, call again unchanged:\n- ${warnings.join('\n- ')}`)
          }
          const card = await describeWrite(name, safe, read)
          if (warnings.length) card.warnings.unshift(`${warnings.length} possible issue${warnings.length === 1 ? '' : 's'}: ${warnings.slice(0, 5).join('; ')}${warnings.length > 5 ? '; …' : ''}`)
          return card
        }
        const themeError = themeCheckError(name, safe, (themeFails.get(name) ?? 0) + 1)
        if (themeError) { themeFails.set(name, (themeFails.get(name) ?? 0) + 1); throw new Error(themeError) }
        if (name === 'forms_create' || name === 'forms_update') {
          // The form self-check: every button does something (the List entry pattern is wired by the service), rules are valid.
          const check = await formWriteCheck(name, safe, read)
          const key = `${name}:${String(safe.form_id ?? safe.name ?? '')}`
          if (check?.problems.length && !selfChecked.has(key)) {
            selfChecked.add(key)
            throw new Error(`${SELF_CHECK_PREFIX}: ${check.problems.length} form issue${check.problems.length === 1 ? '' : 's'} — fix them and call ${name} again with the corrected form; if one is intended, call again unchanged:\n- ${check.problems.slice(0, 10).join('\n- ')}`)
          }
          const card = await describeWrite(name, safe, read)
          if (check?.auto_wired.length) card.lines.push(...check.auto_wired.map((w) => w.replace(/^Button "[^"]+" \(([^)]*)\) had no click rule: added /, 'Button “$1”: adds the rule ')))
          if (check?.problems.length) card.warnings.unshift(`${check.problems.length} form issue${check.problems.length === 1 ? '' : 's'}: ${check.problems.slice(0, 3).join('; ')}${check.problems.length > 3 ? '; …' : ''}`)
          return card
        }
        return describeWrite(name, safe, read)
      } : undefined,
      run: async (args, env) => {
        let safe = write ? draftOnlyArgs(name, args) : args
        if (name === 'data_rows_bulk_delete') {
          // The ids the card showed (recomputed when the card came from an earlier request).
          const ids = pinnedRows.get(JSON.stringify(args)) ?? (await describeRowWrite(name, safe, read) as any).resolved_row_ids
          safe = { table_id: safe.table_id, row_ids: ids }
        }
        let filter: string | null = null
        if (name.endsWith('_list')) ({ args: safe, filter } = listArgs(def.inputSchema, safe))
        if (!write && WRAPPER_ARGS.some((k) => k in safe)) { safe = { ...safe }; for (const k of WRAPPER_ARGS) delete safe[k] }
        // Edits land in the form's draft: an editor reads the draft (when there is one) so a second edit builds on the first.
        if (name === 'forms_get' && safe.version === undefined && holdsPermission(permissions, 'forms.edit')) safe = { ...safe, version: 'draft' }
        const raw = await call(name, safe)
        let payload = name.endsWith('_list') ? compactListPayload(raw) : write ? raw : compactRead(name, args, raw)
        if (filter && payload && !payload.error) {
          const key = Object.keys(payload).find((k) => Array.isArray(payload[k]))
          if (key) { const f = filter.toLowerCase(); const items = payload[key].filter((it: any) => String(it?.name ?? '').toLowerCase().includes(f)); payload = { ...payload, [key]: items, count: items.length } }
        }
        if (payload?.error) return { result: payload, ok: false }
        if (name === 'integrations_test') return { result: payload }
        if (APP_WRITE_TOOLS.has(name)) return { result: appWriteResult(name, payload, env) }
        if (write && name.startsWith('data_rows_')) {
          const count = name === 'data_rows_import' ? Number(payload?.counts?.inserted ?? 0) + Number(payload?.counts?.updated ?? 0) : Number(payload?.created ?? payload?.updated ?? payload?.deleted ?? 0)
          const tableId = payload?.table_id ?? (/^[0-9a-f-]{36}$/i.test(String(safe.table_id)) ? safe.table_id : null)
          env.emit({ type: 'changed', kind: 'data_rows', id: tableId, title: `${count} row${count === 1 ? '' : 's'}`, href: hrefFor('data_rows', tableId), action: name === 'data_rows_create' || name === 'data_rows_import' ? 'created' : name === 'data_rows_update' ? 'updated' : 'deleted' })
        } else if (write) {
          const item = changedItem(name, safe, payload)
          if (name === 'form_controls_create' && item.id) {
            // Never active on its own: disable the new control (an admin enables it).
            await call('form_controls_update', { form_control_id: item.id, enabled: false })
          }
          env.emit({ type: 'changed', kind, id: item.id, title: item.name ?? noun, href: hrefFor(kind, item.id), action: name.endsWith('_create') ? 'created' : 'updated' })
          // Read back and checked on the saved version: the build report (the model relays it; the panel shows it).
          if (item.id && REPORTED_WRITES.has(name)) {
            const r = await report([{ key: 'item', kind, id: item.id, name: item.name ?? noun, href: hrefFor(kind, item.id) }], { item: safe }, name === 'workflows_create').catch(() => null)
            if (r) {
              env.emit({ type: 'build_report', id: `${env.toolCallId}-report`, title: `${name.endsWith('_create') ? 'Built' : 'Changed'}: ${item.name ?? noun}`, report: r })
              payload = { ...payload, report: r, report_text: renderBuildReport(r), note: REPORT_NOTE }
            }
          }
        }
        return { result: payload }
      },
    }]
  }), ...planTools, ...referenceTools, ...goLiveTools({ call, permissions, svc })]
  // Deferred groups (not for the open builder's area).
  const deferred = new Set<string>()
  if (!allTools) for (const t of out) { const g = toolGroupOf(t.name); if (g && !(area && TOOL_GROUPS[g].areas.includes(area))) { t.group = g; deferred.add(g) } }
  return deferred.size ? [...out, loadToolsTool([...deferred])] : out
}

/** The MCP context for a signed-in person (as a user API key would be): their permissions, every resource. */
export function personMcpContext(params: { tenantId: string; userId: string; permissions: ReadonlySet<string>; serviceDb: unknown }): McpContext {
  return {
    tenantId: params.tenantId,
    supabase: params.serviceDb,
    actingUserId: params.userId,
    keyType: 'user',
    permissions: [...params.permissions],
    scopes: { workflow_ids: [], table_ids: [] },
    credentialOwnerId: params.userId,
    // Audit rows of the Agent's changes say so (metadata agent: true).
    via: 'agent',
  }
}
