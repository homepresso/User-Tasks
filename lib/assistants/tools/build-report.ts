/**
 * The build report (deterministic — the UI renders it and the model relays
 * it; nothing in it is the model's own summary). After a build every
 * created / changed item is read back from the database as the person and
 * checked on its SAVED version:
 *
 *  - forms: what was sent vs what was stored (fields, rules), the form
 *    self-check (dead buttons, rules), a dry-run submission of sample values
 *    against the saved form, and who can open it;
 *  - data tables: the columns stored;
 *  - decision tables: rules that could never match;
 *  - workflows: the shared integrity check (workflows_validate on the saved
 *    draft), a sandboxed test run (nothing sent or written) of one path,
 *    whether it is live, and User Tasks assigned to the builder for testing;
 *  - agents: whether they are on.
 *
 * Sections: "What I built" (links), "What needs your attention" (each issue
 * and its fix), "Not live yet" (what is left before people can use it, with
 * the tool that does it), and the test runs.
 */
import { formSelfCheck } from './build-plan'
import { decisionRuleProblems } from '@/lib/decision-table-engine'
import { layoutFormRules } from '@/lib/forms/form-rules'
import { valueFields, normalizeTaskFields } from '@/lib/task-field-schema'
import { SampleDataMissing, type AgentTestReport } from '@/lib/services/workflow-agent-test'
import type { BuildReport } from '../types'

/* eslint-disable @typescript-eslint/no-explicit-any -- tool payloads are JSON */

export interface BuiltItem { key?: string; kind: string; id: string; name: string; href: string | null }
export type { BuildReport }

export interface BuildReportDeps {
  /** Reads as the person (MCP tools): forms_get, data_tables_get, decision_tables_get, workflows_get, workflows_validate, agents_get. */
  read: (name: string, args: Record<string, any>) => Promise<any>
  /** Sandboxed workflow test run (lib/services/workflow-agent-test.ts); absent: no test runs. */
  testRun?: (workflowId: string) => Promise<AgentTestReport>
  /** Dry-run submission of sample values against the saved form; absent: skipped. */
  trySubmit?: (formId: string) => Promise<{ valid: boolean; message?: string; field_errors?: Record<string, string> }>
  /** Grants on a form (who can open / submit it); absent: not checked. */
  formGrants?: (formId: string) => Promise<number>
}

const json = (v: unknown): any => {
  if (typeof v !== 'string') return v
  try { return JSON.parse(v) } catch { return undefined }
}
const arr = (v: unknown): any[] => (Array.isArray(json(v)) ? json(v) : [])
const NOUN: Record<string, string> = { data_table: 'Data table', form: 'Form', decision_table: 'Decision table', workflow: 'Workflow', report: 'Report', agent: 'Agent', email_template: 'Email template', app: 'App' }

/** Read back and check what a build created; `sent`: the create arguments per item key (for the stored-vs-sent comparison). */
export async function buildReport(items: BuiltItem[], deps: BuildReportDeps, sent: Record<string, Record<string, any>> = {}): Promise<BuildReport> {
  const report: BuildReport = { built: [], attention: [], not_live: [], tests: [] }
  const attention = (item: string, issue: string, fix: string) => report.attention.push({ item, issue, fix })
  const needsRows = (item: string, e: SampleDataMissing) => {
    report.tests.push({ item, status: 'skipped', summary: e.message })
    for (const t of e.tables) if (!report.not_live.some((n) => n.item === t)) report.not_live.push({ item: t, what: 'has no rows yet: lookups on it offer nothing, so nobody can complete the form', action: 'Add its rows (data_rows_create, or in Data), then test again (workflows_test_run / forms_test_submission)' })
  }
  for (const it of items) {
    report.built.push({ kind: NOUN[it.kind] ?? it.kind, name: it.name, href: it.href })
    const args = (it.key && sent[it.key]) || {}
    try {
      if (it.kind === 'form') {
        const res = await deps.read('forms_get', { form_id: it.id, version: 'draft' })
        const form = res?.form ?? res
        if (!form || res?.error) { attention(it.name, `could not be read back (${res?.error ?? 'not found'})`, 'Open it in the form designer to check it was saved'); continue }
        const sentFields = valueFields(normalizeTaskFields(arr(args.fields)))
        const savedFields = valueFields(normalizeTaskFields(arr(form.fields)))
        if (args.fields !== undefined && savedFields.length < sentFields.length) {
          const lost = sentFields.filter((f) => !savedFields.some((s) => s.key === f.key)).map((f) => f.key)
          attention(it.name, `${lost.length} field${lost.length === 1 ? ' was' : 's were'} not saved: ${lost.join(', ')}`, 'Add them again with forms_update')
        }
        const sentRules = layoutFormRules(json(args.layout)).length
        const savedRules = layoutFormRules(form.layout).length
        if (savedRules < sentRules) attention(it.name, `${sentRules - savedRules} of ${sentRules} rules were not saved`, 'Re-send the rules with forms_update (the whole layout)')
        for (const p of formSelfCheck(form.fields, form.layout).problems) attention(it.name, p, 'Fix with forms_update')
        if (deps.trySubmit) {
          const tried = await deps.trySubmit(it.id).catch((e: unknown) => {
            // A required lookup on a table with no rows yet: no fair sample (not a form problem) — it is not ready to use yet.
            if (e instanceof SampleDataMissing) { needsRows(it.name, e); return null }
            return null
          })
          if (tried && !tried.valid) attention(it.name, `a sample submission is refused: ${tried.message ?? 'invalid'}${tried.field_errors ? ` (${Object.entries(tried.field_errors).slice(0, 4).map(([k, v]) => `${k}: ${v}`).join('; ')})` : ''}`, 'Check the field settings and rules (required fields, validation) with forms_update')
          if (tried?.valid) report.tests.push({ item: it.name, status: 'passed', summary: 'A sample submission passes the saved form\'s checks (nothing stored)' })
        }
        if (deps.formGrants && form.available_in_menu !== false) {
          const grants = await deps.formGrants(it.id).catch(() => null)
          if (grants === 0) report.not_live.push({ item: it.name, what: 'nobody has been given access: it is in no one\'s Forms menu', action: 'Grant access to the people who use it (forms_access_grant), or from the form\'s Access tab' })
        }
      }
      if (it.kind === 'data_table') {
        const res = await deps.read('data_tables_get', { table_id: it.id })
        const table = res?.table ?? res
        const sentCols = arr(args.columns).length
        const savedCols = arr(table?.columns).filter((c: any) => !['id', 'date_created'].includes(String(c?.key))).length
        if (res?.error) attention(it.name, `could not be read back (${res.error})`, 'Open it in Data to check it was saved')
        else if (sentCols && savedCols < sentCols) attention(it.name, `${sentCols - savedCols} of ${sentCols} columns were not saved`, 'Add them with data_tables_update_schema')
      }
      if (it.kind === 'decision_table') {
        const res = await deps.read('decision_tables_get', { decision_table_id: it.id })
        const dt = res?.decision_table ?? res
        for (const p of decisionRuleProblems(arr(dt?.rules), arr(dt?.inputs))) attention(it.name, p, 'Fix the rule with decision_tables_update')
        if (dt && !arr(dt.rules).length) attention(it.name, 'has no rules: every call returns no outputs', 'Add rules with decision_tables_update')
      }
      if (it.kind === 'workflow') {
        const [wf, check] = await Promise.all([deps.read('workflows_get', { workflow_id: it.id }), deps.read('workflows_validate', { workflow_id: it.id })])
        const workflow = wf?.workflow ?? wf
        for (const e of arr(check?.node_errors)) for (const msg of arr(e?.errors)) attention(it.name, `${e.nodeLabel ?? e.nodeId}: ${msg}`, 'Complete the step with workflows_update')
        for (const w of arr(check?.warnings)) {
          if (w?.severity === 'info') {
            if (w.kind === 'assigned_for_testing') report.not_live.push({ item: it.name, what: `“${w.node_label}” is assigned to you for testing`, action: 'Change the assignee before publishing (workflows_update, or in the editor)' })
            continue
          }
          attention(it.name, `${w.severity === 'error' ? 'Cannot work: ' : ''}${w.node_label}: ${w.message}`, w.suggestion ? `Use ${w.suggestion} (workflows_update)` : 'Fix with workflows_update')
        }
        // Readability (lib/workflow-readability): what the designer user would struggle to follow.
        for (const r of arr(check?.readability).filter((x: any) => x?.severity === 'warning').slice(0, 5)) attention(it.name, `readability: ${r.message}`, String(r.hint ?? 'workflows_patch'))
        if (workflow && workflow.is_active !== true) report.not_live.push({ item: it.name, what: 'an inactive draft: nothing starts it yet', action: 'Publish and turn it on (workflows_publish) once the issues above are fixed' })
        if (deps.testRun && !arr(check?.warnings).some((w: any) => w?.severity === 'error') && !arr(check?.node_errors).length) {
          const t = await deps.testRun(it.id).catch((e: Error) => e instanceof SampleDataMissing ? (needsRows(it.name, e), null) : ({ status: 'error', errors: [e.message], steps: [], path: [], simulated: [], warnings: [], not_reached: [], variables: {}, run_id: null }) as AgentTestReport)
          if (!t) continue
          const reached = t.steps.filter((s) => s.status === 'success').length
          report.tests.push({
            item: it.name,
            status: t.errors.length ? 'failed' : 'passed',
            summary: `Test run (sandbox — nothing sent or written): ${reached} step${reached === 1 ? '' : 's'} ran${t.path.length ? `, path ${t.path.map((p) => `${p.step} → ${p.outcome}`).join(', ')}` : ''}${t.simulated.length ? `; simulated: ${t.simulated.slice(0, 6).join(', ')}` : ''}${t.errors.length ? `; errors: ${t.errors.slice(0, 3).join('; ')}` : ''}`,
          })
          for (const e of t.errors.slice(0, 3)) attention(it.name, `test run: ${e}`, 'Fix the step (workflows_update), then test again (workflows_test_run)')
          for (const w of t.warnings.slice(0, 3)) attention(it.name, `test run: ${w}`, 'Check the step it names')
        }
      }
      if (it.kind === 'agent') {
        const res = await deps.read('agents_get', { agent_id: it.id })
        const agent = res?.agent ?? res
        if (agent && agent.is_active === false) report.not_live.push({ item: it.name, what: 'the agent is off: Run agent steps that use it fail', action: 'Test it in the playground, then turn it on (agents_activate)' })
      }
    } catch (error) {
      attention(it.name, `could not be checked: ${(error as Error).message}`, 'Open it to check it')
    }
  }
  return report
}

/** The report as plain lines (what the model relays as-is). */
export function renderBuildReport(r: BuildReport): string {
  const lines: string[] = ['What I built:', ...r.built.map((b) => `- ${b.kind}: ${b.name}${b.href ? ` (${b.href})` : ''}`)]
  lines.push('', r.attention.length ? 'What needs your attention:' : 'What needs your attention: nothing — every check passed.')
  for (const a of r.attention) lines.push(`- ${a.item}: ${a.issue} — fix: ${a.fix}`)
  if (r.tests.length) { lines.push('', 'Tests:'); for (const t of r.tests) lines.push(`- ${t.item}: ${t.status} — ${t.summary}`) }
  lines.push('', r.not_live.length ? 'Not live yet:' : 'Not live yet: nothing left — it is ready to use.')
  for (const n of r.not_live) lines.push(`- [ ] ${n.item}: ${n.what} — ${n.action}`)
  return lines.join('\n')
}
