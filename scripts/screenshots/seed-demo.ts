/**
 * Seed the "Northwind Trading" demo workspace used for the docs/marketing
 * screenshots. Re-runnable: everything is find-or-create by name.
 *
 *   scripts/screenshots/README.md has the full recipe. In short:
 *   node scripts/screenshots/mock-services.mjs &          # mock ERP / Splunk / webhooks
 *   npx tsx scripts/screenshots/seed-demo.ts              # with local-stack env exported
 *
 * Only the tenant bootstrap and the API-key mint use the service role; all
 * other data goes through the public REST API (/api/v1) so it is realistic.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- loosely typed API payloads */
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  APP_URL, DEMO, FAKE_TOKEN, MOCK_URL, OUT, assertLocal, ensureDir, makeApi, readState, requireTool, sleep, writeState,
} from './common'

assertLocal()

const CRON_SECRET = process.env.CRON_SECRET ?? ''
const state = readState()
const log = (msg: string) => console.log(`• ${msg}`)

// ─── Service-role steps: tenant + API key ───

async function ensureTenantAndKey(): Promise<string> {
  const { createClient } = requireTool('@supabase/supabase-js')
  const bcrypt = requireTool('bcryptjs')
  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })

  let { data: tenant } = await sb.from('tenants').select('id, name, slug').eq('slug', DEMO.slug).maybeSingle()
  if (!tenant) {
    const { provisionTenant } = await import('../../lib/tenant-provisioning')
    const result = await provisionTenant(sb, {
      fullName: DEMO.name, email: DEMO.email, password: DEMO.password, company: DEMO.org,
      onboardingCompleted: false, userMetadata: { bootstrap: true },
      settings: { bootstrap: { source: 'screenshots', created_at: new Date().toISOString() } },
    })
    if (!result.ok) throw new Error(`provisionTenant failed: ${result.ok === false ? (result as any).error ?? (result as any).reason : ''}`)
    ;({ data: tenant } = await sb.from('tenants').select('id, name, slug').eq('slug', DEMO.slug).single())
    log(`created tenant ${DEMO.org}`)
  }
  const { data: user, error: uerr } = await sb.from('users').select('id, tenant_id').eq('email', DEMO.email).eq('tenant_id', tenant.id).maybeSingle()
  if (uerr || !user) throw new Error(`demo owner ${DEMO.email} not found in tenant ${tenant.id}: ${uerr?.message ?? ''}`)
  state.tenant_id = tenant.id
  state.user_id = user.id
  // No "Welcome to UserTasks" dialog or "Getting started" launcher in the shots ("Don't show again").
  {
    const { data: me } = await sb.from('users').select('preferences').eq('id', user.id).single()
    const prefs = (me?.preferences ?? {}) as Record<string, any>
    const at = new Date().toISOString()
    const onboarding = { ...(prefs.onboarding ?? {}), [tenant.id]: { ...(prefs.onboarding?.[tenant.id] ?? {}), status: 'never', never_at: at, welcomed_at: at, updated_at: at } }
    await sb.from('users').update({ preferences: { ...prefs, onboarding } }).eq('id', user.id)
  }

  const keyFile = join(OUT, 'api-key.txt')
  if (existsSync(keyFile)) {
    const existing = (await import('node:fs')).readFileSync(keyFile, 'utf8').trim()
    const res = await fetch(`${APP_URL}/api/v1/me`, { headers: { authorization: `Bearer ${existing}` } })
    if (res.ok) {
      // Keep the demo key on every permission (new ones appear as features ship).
      const { PERMISSION_KEYS } = await import('../../lib/permissions')
      await sb.from('api_keys').update({ permissions: [...PERMISSION_KEYS] }).eq('tenant_id', tenant.id).eq('key_prefix', existing.slice(0, 8))
      return existing
    }
  }
  const { PERMISSION_KEYS } = await import('../../lib/permissions')
  const token = 'ut_' + randomBytes(32).toString('hex')
  const { error } = await sb.from('api_keys').insert({
    tenant_id: tenant.id, name: 'Screenshots demo', key_prefix: token.slice(0, 8), key_hash: await bcrypt.hash(token, 10),
    key_type: 'tenant', created_by: user.id, permissions: [...PERMISSION_KEYS],
  })
  if (error) throw new Error(`api key insert failed: ${error.message}`)
  ensureDir(OUT)
  writeFileSync(join(OUT, '.gitignore'), '*\n')
  writeFileSync(keyFile, token + '\n', { mode: 0o600 })
  log('minted demo API key → scripts/screenshots/.out/api-key.txt')
  return token
}

/** --reset-runs: delete the demo workflows' runs, queue jobs and tasks so a fresh batch can be started. */
async function resetRuns(workflowIds: string[]) {
  const { createClient } = requireTool('@supabase/supabase-js')
  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  const ids = workflowIds.filter(Boolean)
  for (const [table, column] of [['tasks', 'workflow_id'], ['workflow_queue', 'workflow_id'], ['workflow_runs', 'workflow_id']] as const) {
    const { error } = await sb.from(table).delete().eq('tenant_id', state.tenant_id).in(column, ids)
    if (error) throw new Error(`reset ${table}: ${error.message}`)
  }
  log('reset demo runs, queue jobs and tasks')
}

// ─── REST helpers ───

type Api = ReturnType<typeof makeApi>

/** The list payload's array (lists come back as { <resource>: [...], total }). */
function items(data: any): any[] {
  if (Array.isArray(data)) return data
  if (data && typeof data === 'object') {
    for (const value of Object.values(data)) if (Array.isArray(value)) return value
  }
  return []
}

async function findByName(api: Api, listPath: string, name: string): Promise<any | null> {
  const list = items(await api('GET', `${listPath}${listPath.includes('?') ? '&' : '?'}limit=200`))
  return list.find((row) => row.name === name) ?? null
}

/** Find-or-create by name; `update` (optional) brings an existing record in line. */
async function upsert(api: Api, label: string, listPath: string, name: string, create: () => Promise<any>, update?: (existing: any) => Promise<any>): Promise<any> {
  const existing = await findByName(api, listPath, name)
  if (existing) {
    if (update) await update(existing)
    log(`${label} "${name}" exists (${existing.id})`)
    return existing
  }
  const created = await create()
  const record = created?.[Object.keys(created).find((k) => created[k] && typeof created[k] === 'object' && 'id' in created[k]) ?? ''] ?? created
  log(`${label} "${name}" created (${record?.id ?? record?.workflow_id ?? '?'})`)
  return (await findByName(api, listPath, name)) ?? record
}

// ─── Data ───

const VENDOR_ROWS = [
  { vendor_id: 'V-1001', name: 'Contoso Office Supplies', category: 'Office', risk: 'Low', country: 'United States', iban: 'GB33BUKB20201555555555', payment_terms: 30, active: true },
  { vendor_id: 'V-1002', name: 'Fabrikam Logistics', category: 'Logistics', risk: 'Medium', country: 'Mexico', iban: 'DE89370400440532013000', payment_terms: 45, active: true },
  { vendor_id: 'V-1003', name: 'Litware Hardware', category: 'Capex', risk: 'High', country: 'United States', iban: 'FR1420041010050500013M02606', payment_terms: 30, active: true },
  { vendor_id: 'V-1004', name: 'Tailspin Consulting', category: 'Services', risk: 'Medium', country: 'Canada', iban: 'NL91ABNA0417164300', payment_terms: 20, active: true },
  { vendor_id: 'V-1005', name: 'Adventure Works Catering', category: 'Facilities', risk: 'Low', country: 'United States', iban: 'GB29NWBK60161331926819', payment_terms: 14, active: true },
  { vendor_id: 'V-1006', name: 'Proseware Software', category: 'IT', risk: 'Low', country: 'Ireland', iban: 'IE29AIBK93115212345678', payment_terms: 30, active: true },
  { vendor_id: 'V-1007', name: 'Wide World Importers', category: 'Logistics', risk: 'High', country: 'Singapore', iban: 'SG00WWIB00000000000000', payment_terms: 60, active: false },
  { vendor_id: 'V-1099', name: 'Woodgrove Utilities', category: 'Facilities', risk: 'Medium', country: 'United Kingdom', iban: 'GB82WEST12345698765432', payment_terms: 20, active: true },
]

const EMAIL_HTML = `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0f172a">
  <h2 style="margin:0 0 12px">Invoice {{invoice_number}} approved</h2>
  <p>Hi {{requester_name}},</p>
  <p>Your invoice from <strong>{{vendor_name}}</strong> for <strong>{{currency}} {{=FORMAT_NUMBER(amount, 2)}}</strong> was approved by {{approver_level}} and is scheduled for payment.</p>
  <table style="border-collapse:collapse;width:100%;margin:16px 0">
    <tr><td style="padding:6px 0;color:#64748b">Cost centre</td><td style="padding:6px 0">{{task_data.cost_centre}}</td></tr>
    <tr><td style="padding:6px 0;color:#64748b">Approver comment</td><td style="padding:6px 0">{{task_data.comment}}</td></tr>
  </table>
  <p style="color:#64748b;font-size:13px">Northwind Trading · Accounts payable</p>
</div>`

const IBAN_SOURCE = `/**
 * Validate an IBAN (ISO 13616): length per country + mod-97 checksum.
 */
async function run(inputs) {
  const iban = String(inputs.iban ?? '').replace(/\\s+/g, '').toUpperCase()
  const lengths = { DE: 22, FR: 27, GB: 22, IE: 22, NL: 18, NZ: 0 }
  const country = iban.slice(0, 2)
  if (!/^[A-Z]{2}\\d{2}[A-Z0-9]+$/.test(iban)) {
    return { outputs: { valid: false, reason: 'Malformed IBAN', country } }
  }
  if (lengths[country] && iban.length !== lengths[country]) {
    return { outputs: { valid: false, reason: 'Wrong length for ' + country, country } }
  }
  const rearranged = iban.slice(4) + iban.slice(0, 4)
  const digits = rearranged.replace(/[A-Z]/g, (c) => String(c.charCodeAt(0) - 55))
  let remainder = 0
  for (const d of digits) remainder = (remainder * 10 + Number(d)) % 97
  return { outputs: { valid: remainder === 1, reason: remainder === 1 ? 'OK' : 'Checksum mismatch', country } }
}
module.exports = { run }
`

// Canvas layout: node cards are 224 px wide (x/y are the card's top-left);
// three 264 px columns, 135 px rows; offset so the graph sits centred in the
// designer canvas at 60% zoom.
const COL = { left: 300, mid: 564, right: 828 }
const ROW = (n: number) => 30 + n * 135

function invoiceWorkflow(ids: { getVendor: string; createPayment: string; table: string; template: string; userId: string }) {
  const nodes = [
    { id: 'trigger', type: 'webhook_received', label: 'Invoice received', position: { x: COL.mid, y: ROW(0) }, config: {} },
    { id: 'title', type: 'set_title', label: 'Set title', position: { x: COL.mid, y: ROW(1) }, config: { title: 'Invoice {{invoice_number}} · {{currency}} {{amount}}' } },
    {
      id: 'vendor', type: 'call_reference', label: 'Get vendor', position: { x: COL.mid, y: ROW(2) },
      config: {
        reference_id: ids.getVendor,
        input_mappings: { vendor_id: '{{vendor_id}}' },
        output_mappings: {
          name: { enabled: true, variableName: 'vendor_name' },
          risk: { enabled: true, variableName: 'vendor_risk' },
          category: { enabled: true, variableName: 'vendor_category' },
        },
      },
    },
    {
      id: 'policy', type: 'decision_table', label: 'Approval policy', position: { x: COL.mid, y: ROW(3) },
      config: { decision_table_id: ids.table, input_mappings: { amount: '{{amount}}', vendor_risk: '{{vendor_risk}}', category: '{{vendor_category}}' } },
    },
    {
      id: 'auto', type: 'condition', label: 'Auto-approve?', position: { x: COL.mid, y: ROW(4) },
      config: { branches: [{ label: 'Auto-approve', logic: 'and', rules: [{ field: '{{auto_approve}}', operator: 'equals', value: 'true' }] }], has_else: true },
    },
    { id: 'log_auto', type: 'log', label: 'Log auto-approval', position: { x: COL.left, y: ROW(5) }, config: { message: 'Invoice {{invoice_number}} auto-approved by policy rule "{{rule_label}}"', level: 'info' } },
    {
      id: 'approve', type: 'user_task', label: 'Approve invoice', position: { x: COL.right, y: ROW(5) },
      config: {
        task_title: 'Approve invoice {{invoice_number}} — {{vendor_name}}',
        task_description: '{{vendor_name}} invoiced {{currency}} {{amount}}. Policy rule "{{rule_label}}" requires {{approver_level}} approval.',
        task_priority: 'high',
        outcomes: ['Approved', 'Rejected'],
        assignment_type: 'individual',
        assignee_mode: 'specific',
        assignee_id: ids.userId,
        due_date_mode: 'relative', due_offset_amount: 2, due_offset_unit: 'days',
        fields: [
          { key: 'amount', label: 'Amount', type: 'number', required: true, default: '{{amount}}' },
          { key: 'cost_centre', label: 'Cost centre', type: 'choice', required: true, options: ['CC-100 Operations', 'CC-200 Sales', 'CC-300 IT', 'CC-400 Facilities'] },
          { key: 'comment', label: 'Comment', type: 'text', placeholder: 'Reason for approving or rejecting' },
        ],
      },
    },
    {
      id: 'notify', type: 'send_email', label: 'Email requester', position: { x: COL.mid, y: ROW(6) + 25 }, onError: 'continue',
      config: { to: '{{requester_email}}', email_template_id: ids.template },
    },
    { id: 'log_reject', type: 'log', label: 'Log rejection', position: { x: COL.right, y: ROW(6) + 25 }, config: { message: 'Invoice {{invoice_number}} rejected: {{task_data.comment}}', level: 'warn' } },
    {
      id: 'pay', type: 'call_reference', label: 'Create payment', position: { x: COL.mid, y: ROW(7) + 20 },
      config: {
        reference_id: ids.createPayment,
        input_mappings: { vendor_id: '{{vendor_id}}', amount: '{{amount}}', invoice_number: '{{invoice_number}}' },
        output_mappings: { payment_id: { enabled: true, variableName: 'payment_id' } },
      },
    },
    { id: 'end', type: 'end_workflow', label: 'Done', position: { x: COL.mid, y: ROW(8) + 15 }, config: { reason: 'Invoice {{invoice_number}} processed' } },
  ]
  const edges = [
    { id: 'e-trigger-title', source: 'trigger', target: 'title' },
    { id: 'e-title-vendor', source: 'title', target: 'vendor' },
    { id: 'e-vendor-policy', source: 'vendor', target: 'policy' },
    { id: 'e-policy-auto', source: 'policy', target: 'auto' },
    { id: 'e-auto-yes', source: 'auto', target: 'log_auto', label: 'Auto-approve' },
    { id: 'e-auto-no', source: 'auto', target: 'approve', label: 'Else' },
    { id: 'e-approved', source: 'approve', target: 'notify', label: 'Approved' },
    { id: 'e-rejected', source: 'approve', target: 'log_reject', label: 'Rejected' },
    { id: 'e-auto-pay', source: 'log_auto', target: 'pay' },
    { id: 'e-notify-pay', source: 'notify', target: 'pay' },
    { id: 'e-pay-end', source: 'pay', target: 'end' },
    { id: 'e-reject-end', source: 'log_reject', target: 'end' },
  ]
  const user_variables = [
    { id: 'v-invoice', name: 'invoice_number', type: 'string', defaultValue: '', description: 'Supplier invoice number' },
    { id: 'v-vendor', name: 'vendor_id', type: 'string', defaultValue: '', description: 'ERP vendor id (V-1001…)' },
    { id: 'v-amount', name: 'amount', type: 'number', defaultValue: '0', description: 'Invoice total' },
    { id: 'v-currency', name: 'currency', type: 'string', defaultValue: 'USD', description: 'ISO currency code' },
    { id: 'v-req', name: 'requester_email', type: 'string', defaultValue: '', description: 'Who submitted the invoice' },
  ]
  return { nodes, edges, user_variables }
}

const INVOICES = [
  { invoice_number: 'INV-24017', vendor_id: 'V-1001', amount: 420.5, currency: 'USD', requester_name: 'Nina Patel', requester_email: 'nina@northwind.example' },
  { invoice_number: 'INV-24018', vendor_id: 'V-1002', amount: 8950, currency: 'USD', requester_name: 'Owen Fischer', requester_email: 'owen@northwind.example' },
  { invoice_number: 'INV-24019', vendor_id: 'V-1003', amount: 32400, currency: 'USD', requester_name: 'Rosa Delgado', requester_email: 'rosa@northwind.example' },
  { invoice_number: 'INV-24020', vendor_id: 'V-1004', amount: 12600, currency: 'USD', requester_name: 'Nina Patel', requester_email: 'nina@northwind.example' },
  { invoice_number: 'INV-24021', vendor_id: 'V-1099', amount: 2310.75, currency: 'USD', requester_name: 'Owen Fischer', requester_email: 'owen@northwind.example' },
  { invoice_number: 'INV-24022', vendor_id: 'V-1006', amount: 4200, currency: 'USD', requester_name: 'Theo Grant', requester_email: 'theo@northwind.example' },
  { invoice_number: 'INV-24023', vendor_id: 'V-1005', amount: 760, currency: 'USD', requester_name: 'Theo Grant', requester_email: 'theo@northwind.example' },
  { invoice_number: 'INV-24024', vendor_id: 'V-1002', amount: 5480, currency: 'USD', requester_name: 'Rosa Delgado', requester_email: 'rosa@northwind.example' },
]

// ─── Steps ───

async function seedIntegration(api: Api) {
  const config = { base_url: `${MOCK_URL}`, auth_type: 'bearer', auth_config: { token: FAKE_TOKEN }, headers: {} }
  const integration = await upsert(api, 'integration', '/integrations', 'Northwind ERP',
    () => api('POST', '/integrations', { name: 'Northwind ERP', type: 'rest_api', config, tags: ['finance', 'erp'] }))
  const refs = items(await api('GET', `/integrations/${integration.id}/references?limit=100`))
  const ensureRef = async (name: string, body: any) => {
    const found = refs.find((r) => r.name === name)
    if (found) return found
    const created = await api('POST', `/integrations/${integration.id}/references`, { name, ...body })
    log(`reference "${name}" created`)
    return created?.reference ?? created
  }
  const getVendor = await ensureRef('Get vendor', {
    description: 'Fetch the vendor master record (name, category, risk rating, IBAN)',
    method: 'GET', path_template: '/vendors/{{vendor_id}}',
    inputs: [{ name: 'vendor_id', type: 'string', required: true, location: 'path' }],
    outputs: [
      { name: 'name', path: 'name', type: 'string' }, { name: 'category', path: 'category', type: 'string' },
      { name: 'risk', path: 'risk', type: 'string' }, { name: 'iban', path: 'iban', type: 'string' },
      { name: 'payment_terms_days', path: 'payment_terms_days', type: 'number' },
    ],
    tags: ['vendors'],
  })
  const createPayment = await ensureRef('Create payment', {
    description: 'Schedule a vendor payment in the ERP',
    method: 'POST', path_template: '/payments',
    body_template: '{"vendor_id":"{{vendor_id}}","amount":{{amount}},"invoice_number":"{{invoice_number}}"}',
    inputs: [
      { name: 'vendor_id', type: 'string', required: true, location: 'body' },
      { name: 'amount', type: 'number', required: true, location: 'body' },
      { name: 'invoice_number', type: 'string', required: true, location: 'body' },
    ],
    outputs: [{ name: 'payment_id', path: 'payment_id', type: 'string' }, { name: 'status', path: 'status', type: 'string' }, { name: 'scheduled_for', path: 'scheduled_for', type: 'string' }],
    tags: ['payments'],
  })
  await ensureRef('List vendors', {
    description: 'All vendors in the ERP', method: 'GET', path_template: '/vendors', inputs: [],
    outputs: [{ name: 'vendors', path: 'vendors', type: 'array' }], tags: ['vendors'],
  })
  try { await api('POST', `/integrations/${integration.id}/test`, {}) } catch (e) { log(`integration test: ${(e as Error).message}`) }
  state.integration_id = integration.id
  state.get_vendor_reference_id = getVendor.id
  state.create_payment_reference_id = createPayment.id
  return { getVendor: getVendor.id as string, createPayment: createPayment.id as string }
}

async function seedDecisionTable(api: Api) {
  const body = {
    name: 'Invoice approval policy',
    description: 'Who must approve a vendor invoice, by amount, vendor risk and spend category. First matching rule wins.',
    inputs: [
      { key: 'amount', label: 'Amount', type: 'number' },
      { key: 'vendor_risk', label: 'Vendor risk', type: 'text' },
      { key: 'category', label: 'Category', type: 'text' },
    ],
    outputs: [
      { key: 'approver_level', label: 'Approver level', type: 'text' },
      { key: 'auto_approve', label: 'Auto-approve', type: 'boolean' },
    ],
    rules: [
      { label: 'Small, low-risk', conditions: [{ inputKey: 'amount', operator: 'less_than', value: '1000' }, { inputKey: 'vendor_risk', operator: 'equals', value: 'low' }], outputs: { approver_level: 'None', auto_approve: true } },
      { label: 'High-risk vendor', conditions: [{ inputKey: 'vendor_risk', operator: 'equals', value: 'high' }], outputs: { approver_level: 'CFO', auto_approve: false } },
      { label: 'Large invoice', conditions: [{ inputKey: 'amount', operator: 'greater_than_or_equal', value: '25000' }], outputs: { approver_level: 'CFO', auto_approve: false } },
      { label: 'Capital expenditure', conditions: [{ inputKey: 'category', operator: 'equals', value: 'capex' }], outputs: { approver_level: 'Finance director', auto_approve: false } },
      { label: 'Mid-size invoice', conditions: [{ inputKey: 'amount', operator: 'greater_than_or_equal', value: '5000' }], outputs: { approver_level: 'Finance manager', auto_approve: false } },
      { label: 'Everything else', conditions: [], outputs: { approver_level: 'Team lead', auto_approve: false } },
    ],
  }
  const table = await upsert(api, 'decision table', '/decision-tables', body.name, () => api('POST', '/decision-tables', body))
  state.decision_table_id = table.id
  return table.id as string
}

async function seedEmailTemplate(api: Api) {
  const body = {
    name: 'Invoice approved',
    description: 'Sent to the requester when an invoice is approved',
    subject: 'Invoice {{invoice_number}} from {{vendor_name}} approved',
    html_body: EMAIL_HTML,
  }
  const template = await upsert(api, 'email template', '/email-templates', body.name, () => api('POST', '/email-templates', body))
  state.email_template_id = template.id
  return template.id as string
}

async function seedActivity(api: Api) {
  const body = {
    name: 'Validate IBAN',
    description: 'Checks an IBAN\'s country length and mod-97 checksum before a payment is scheduled.',
    source_code: IBAN_SOURCE,
    status: 'active',
    version: '1.2.0',
    icon_name: 'ShieldCheck',
    color: '#0EA5E9',
    tags: ['finance', 'payments'],
    demo_inputs: { iban: 'GB33BUKB20201555555555' },
    manifest: {
      display_name: 'Validate IBAN',
      purpose: 'Reject payments to malformed bank accounts',
      summary: 'Country length + ISO 7064 mod-97 checksum',
      inputs: [{ name: 'iban', label: 'IBAN', type: 'string', required: true, description: 'International bank account number' }],
      outputs: [
        { name: 'valid', label: 'Valid', type: 'boolean' },
        { name: 'reason', label: 'Reason', type: 'string' },
        { name: 'country', label: 'Country', type: 'string' },
      ],
    },
  }
  const activity = await upsert(api, 'custom step', '/workflow-activities', body.name, () => api('POST', '/workflow-activities', body))
  state.activity_id = activity.id
}

async function seedDataTable(api: Api) {
  const body = {
    name: 'Vendors',
    description: 'Approved vendor master (mirrors the ERP)',
    columns: [
      { key: 'vendor_id', name: 'Vendor ID', type: 'text', required: true },
      { key: 'name', name: 'Name', type: 'text', required: true },
      { key: 'category', name: 'Category', type: 'select', options: ['Office', 'Logistics', 'Capex', 'Services', 'Facilities', 'IT'] },
      { key: 'risk', name: 'Risk', type: 'select', options: ['Low', 'Medium', 'High'] },
      { key: 'country', name: 'Country', type: 'text' },
      { key: 'iban', name: 'IBAN', type: 'text' },
      { key: 'payment_terms', name: 'Payment terms (days)', type: 'number' },
      { key: 'active', name: 'Active', type: 'boolean' },
    ],
  }
  const table = await upsert(api, 'data table', '/data-tables', body.name, () => api('POST', '/data-tables', body))
  const rows = items(await api('GET', `/data-tables/${table.id}/rows?limit=200`))
  if (rows.length === 0) {
    await api('POST', `/data-tables/${table.id}/rows`, { rows: VENDOR_ROWS.map((data) => ({ data })) })
    log(`inserted ${VENDOR_ROWS.length} vendor rows`)
  }
  state.data_table_id = table.id
}

async function upsertWorkflow(api: Api, name: string, body: any, notes: string): Promise<string> {
  const existing = await findByName(api, '/workflows', name)
  let id: string
  if (!existing) {
    const created = await api('POST', '/workflows', { name, ...body, is_active: true, publish: true, publish_notes: notes })
    id = created.workflow_id ?? created.id ?? created.workflow?.id
    state.workflow_signatures = { ...(state.workflow_signatures ?? {}), [name]: createHash('sha1').update(JSON.stringify(body)).digest('hex') }
    log(`workflow "${name}" created + published (${id})`)
  } else {
    id = existing.id
    const sig = createHash('sha1').update(JSON.stringify(body)).digest('hex')
    state.workflow_signatures ??= {}
    if (state.workflow_signatures[name] === sig) {
      log(`workflow "${name}" unchanged (${id})`)
      return id
    }
    state.workflow_signatures[name] = sig
    const res = await api('PATCH', `/workflows/${id}`, body)
    if (res?.changed) {
      await api('POST', `/workflows/${id}/publish`, { notes })
      log(`workflow "${name}" updated + republished (${id})`)
    } else {
      log(`workflow "${name}" unchanged (${id})`)
    }
  }
  try { await api('POST', `/workflows/${id}/activate`, {}) } catch { /* already active */ }
  return id
}

async function seedWorkflows(api: Api, ids: { getVendor: string; createPayment: string; table: string; template: string }) {
  const invoice = invoiceWorkflow({ ...ids, userId: state.user_id })
  state.workflow_id = await upsertWorkflow(api, 'Invoice approval', {
    description: 'Look up the vendor, apply the approval policy, route to an approver and schedule the payment.',
    trigger_type: 'webhook_received', tags: ['finance', 'accounts-payable'], ...invoice,
  }, 'Route by approval policy; email requester on approval')

  state.onboarding_workflow_id = await upsertWorkflow(api, 'Vendor onboarding', {
    description: 'Collect and review new vendor details before they can be paid.',
    trigger_type: 'webhook_received', tags: ['finance', 'vendors'],
    nodes: [
      { id: 'trigger', type: 'webhook_received', label: 'Vendor requested', position: { x: COL.mid, y: ROW(0) }, config: {} },
      { id: 'title', type: 'set_title', label: 'Set title', position: { x: COL.mid, y: ROW(1) }, config: { title: 'Onboard {{vendor_name}}' } },
      {
        id: 'review', type: 'user_task', label: 'Review vendor documents', position: { x: COL.mid, y: ROW(2) },
        config: {
          task_title: 'Review vendor documents — {{vendor_name}}', task_priority: 'medium', outcomes: ['Approve', 'Request changes'],
          assignment_type: 'individual', assignee_id: state.user_id,
          fields: [{ key: 'iban', label: 'IBAN', type: 'text', required: true }, { key: 'risk', label: 'Risk rating', type: 'choice', options: ['Low', 'Medium', 'High'] }],
        },
      },
      { id: 'add', type: 'log', label: 'Add to vendor master', position: { x: COL.mid, y: ROW(3) }, config: { message: 'Vendor {{vendor_name}} approved' } },
    ],
    edges: [
      { id: 'e1', source: 'trigger', target: 'title' }, { id: 'e2', source: 'title', target: 'review' },
      { id: 'e3', source: 'review', target: 'add', label: 'Approve' },
    ],
  }, 'Initial version')

  state.sync_workflow_id = await upsertWorkflow(api, 'Nightly payment sync', {
    description: 'Every night, pull the vendor list from the ERP and log the sync.',
    trigger_type: 'schedule', trigger_config: { schedule_mode: 'daily', time_of_day: '02:00', timezone: 'America/Chicago' }, tags: ['finance', 'sync'],
    nodes: [
      { id: 'trigger', type: 'schedule', label: 'Every night at 02:00', position: { x: COL.mid, y: ROW(0) }, config: { schedule_mode: 'daily', time_of_day: '02:00', timezone: 'America/Chicago' } },
      { id: 'fetch', type: 'call_reference', label: 'List vendors', position: { x: COL.mid, y: ROW(1) }, config: { reference_id: state.list_vendors_reference_id ?? '' } },
      { id: 'log', type: 'log', label: 'Log sync', position: { x: COL.mid, y: ROW(2) }, config: { message: 'Vendor sync complete' } },
    ],
    edges: [{ id: 'e1', source: 'trigger', target: 'fetch' }, { id: 'e2', source: 'fetch', target: 'log' }],
  }, 'Initial version')

  // Three typed inputs for the Run dialog shot (text required, number with a default, boolean).
  state.welcome_workflow_id = await upsertWorkflow(api, 'Customer welcome pack', {
    description: 'Send a new customer their welcome pack and set their opening credit limit.',
    trigger_type: 'webhook_received', tags: ['sales', 'customers'],
    user_variables: [
      { id: 'customer_name', name: 'customer_name', type: 'string', defaultValue: '', description: 'Legal name as it appears on the contract', required: true },
      { id: 'credit_limit', name: 'credit_limit', type: 'number', defaultValue: '5000', description: 'Opening credit limit in USD' },
      { id: 'vip', name: 'vip', type: 'boolean', defaultValue: 'false', description: 'Assign an account manager straight away' },
    ],
    nodes: [
      { id: 'trigger', type: 'webhook_received', label: 'New customer', position: { x: COL.mid, y: ROW(0) }, config: {} },
      { id: 'log', type: 'log', label: 'Send welcome pack', position: { x: COL.mid, y: ROW(1) }, config: { message: 'Welcome pack for {{customer_name}} · credit limit {{credit_limit}} · VIP {{vip}}' } },
    ],
    edges: [{ id: 'e1', source: 'trigger', target: 'log' }],
  }, 'Initial version')
}

async function seedReport(api: Api) {
  const body = {
    name: 'Invoice approvals by outcome',
    description: 'Invoice approval runs grouped by status',
    category: 'Finance',
    is_shared: true,
    config: {
      data_source: 'workflow_runs',
      columns: ['status'],
      filters: [],
      group_by: ['status'],
      aggregations: [{ fn: 'COUNT', field: '' }],
      visualization: 'bar',
      sort: { field: '_count', direction: 'desc' },
      row_limit: 100,
      chart_style: { title: 'Invoice approvals by outcome', x_axis_label: 'Run status', y_axis_label: 'Runs' },
    },
  }
  const report = await upsert(api, 'report', '/reports', body.name, () => api('POST', '/reports', body),
    (existing) => api('PATCH', `/reports/${existing.id}`, { description: body.description, config: body.config }))
  state.report_id = report.id
}

/**
 * "Sales orders" data table: about 500 fictional orders (USD) from January to November 2026,
 * generated from a fixed seed so every run inserts the same rows. Monthly revenue grows through the
 * year with a Q4 push, so the summary charts of "Sales performance 2026" are full.
 */
const SALES_REGIONS = ['North America', 'Europe', 'Asia Pacific', 'Latin America'] as const
const SALES_LINES = ['Platform licences', 'Support plans', 'Professional services', 'Training'] as const
const SALES_CHANNELS = ['Direct', 'Partner', 'Online'] as const
const SALES_REPS = ['Priya Shah', 'Marcus Reed', 'Jordan Lee', 'Elena Novak', 'Sam Okafor', 'Ada Brooks']
const SALES_CUSTOMERS = ['Contoso Retail', 'Fabrikam Foods', 'Tailspin Air', 'Litware Labs', 'Proseware Health', 'Adatum Logistics', 'Woodgrove Credit',
  'Northwind Outfitters', 'Coho Vineyards', 'Alpine Ski House', 'Blue Yonder Freight', 'Fourth Coffee', 'Lucerne Publishing', 'Margie Travel',
  'Relecloud Media', 'Trey Research', 'VanArsdel Bakery', 'Wide World Importers', 'Wingtip Toys', 'Humongous Insurance']

function salesOrderRows(): Array<Record<string, unknown>> {
  let s = 20261211
  const rand = () => { s = (s + 0x6d2b79f5) | 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
  const pick = <T,>(list: readonly T[], weights: number[]) => { let r = rand() * weights.reduce((a, b) => a + b, 0); for (let i = 0; i < list.length; i++) { r -= weights[i]; if (r <= 0) return list[i] } return list[list.length - 1] }
  // Orders per month, January to November (whole months only, so the trend does not end in a dip).
  const perMonth = [30, 32, 36, 38, 40, 42, 44, 46, 50, 54, 60]
  const lineBase: Record<string, [number, number]> = { 'Platform licences': [9000, 42000], 'Support plans': [3000, 14000], 'Professional services': [6000, 30000], 'Training': [1200, 6000] }
  const rows: Array<Record<string, unknown>> = []
  let n = 1
  perMonth.forEach((count, month) => {
    const days = new Date(Date.UTC(2026, month + 1, 0)).getUTCDate()
    const growth = 1 + month * 0.035
    for (let i = 0; i < count; i++) {
      const day = 1 + Math.floor(rand() * days)
      const line = pick(SALES_LINES, [36, 26, 24, 14])
      const [lo, hi] = lineBase[line]
      const amount = Math.round(((lo + rand() * (hi - lo)) * growth) / 10) * 10
      rows.push({
        order_id: `SO-${String(26000 + n++)}`,
        customer: SALES_CUSTOMERS[Math.floor(rand() * SALES_CUSTOMERS.length)],
        region: pick(SALES_REGIONS, [44, 30, 17, 9]),
        product_line: line,
        channel: pick(SALES_CHANNELS, [52, 31, 17]),
        sales_rep: SALES_REPS[Math.floor(rand() * SALES_REPS.length)],
        order_date: `2026-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
        amount,
        status: rand() < 0.04 ? 'Cancelled' : rand() < 0.8 ? 'Paid' : 'Invoiced',
      })
    }
  })
  return rows
}

async function seedSalesReport(api: Api) {
  const tableBody = {
    name: 'Sales orders',
    description: 'Orders booked from January to November 2026, by customer, region, product line and channel (USD)',
    columns: [
      { key: 'order_id', name: 'Order', type: 'text', required: true },
      { key: 'customer', name: 'Customer', type: 'text' },
      { key: 'region', name: 'Region', type: 'select', options: [...SALES_REGIONS] },
      { key: 'product_line', name: 'Product line', type: 'select', options: [...SALES_LINES] },
      { key: 'channel', name: 'Channel', type: 'select', options: [...SALES_CHANNELS] },
      { key: 'sales_rep', name: 'Sales rep', type: 'text' },
      { key: 'order_date', name: 'Order date', type: 'date' },
      { key: 'amount', name: 'Amount (USD)', type: 'number' },
      { key: 'status', name: 'Status', type: 'select', options: ['Paid', 'Invoiced', 'Cancelled'] },
    ],
  }
  const table = await upsert(api, 'data table', '/data-tables', tableBody.name, () => api('POST', '/data-tables', tableBody))
  const existing = items(await api('GET', `/data-tables/${table.id}/rows?limit=5`))
  if (existing.length === 0) {
    const rows = salesOrderRows()
    for (let i = 0; i < rows.length; i += 100) await api('POST', `/data-tables/${table.id}/rows`, { rows: rows.slice(i, i + 100).map((data) => ({ data })) })
    log(`inserted ${rows.length} sales order rows`)
  }
  state.sales_table_id = table.id
  // The table's default view shows Amount as USD: the report's money charts inherit that format.
  // Other controls are inferred from the column types; choice columns list their options.
  const col = (key: string, label: string) => ({ key, label })
  const pick = (key: string, label: string, options: readonly string[]) => ({ key, label, control: 'dropdown', control_options: { choices: options.map((value) => ({ value })) } })
  await api('PUT', `/data-tables/${table.id}/views`, { views: [{
    id: 'all_orders', name: 'All orders', default: true, columns: [
      col('order_id', 'Order'), col('customer', 'Customer'), pick('region', 'Region', SALES_REGIONS), pick('product_line', 'Product line', SALES_LINES),
      pick('channel', 'Channel', SALES_CHANNELS), col('sales_rep', 'Sales rep'), col('order_date', 'Order date'),
      { key: 'amount', label: 'Amount', control: 'currency', control_options: { currency: 'USD', decimals: 0 } },
      pick('status', 'Status', ['Paid', 'Invoiced', 'Cancelled']),
    ],
  }] })

  const won = [{ field: 'data_status', operator: 'neq', value: 'Cancelled' }]
  const body = {
    name: 'Sales performance 2026',
    description: 'Revenue and order mix from the Sales orders table, cancelled orders left out',
    category: 'Sales',
    is_shared: true,
    config: {
      data_source: `custom_table_${table.id}`,
      columns: ['data_region', 'data_product_line'],
      filters: won,
      group_by: ['data_region', 'data_product_line'],
      aggregations: [{ fn: 'SUM', field: 'data_amount' }, { fn: 'AVG', field: 'data_amount' }],
      visualization: 'table',
      sort: { field: 'SUM_data_amount', direction: 'desc' },
      row_limit: 100,
      charts: [
        // Money charts inherit USD from the Amount column; the revenue card asks for compact notation ($8.94M).
        { id: 'revenue', title: 'Revenue', type: 'number', measure: { fn: 'sum', field: 'data_amount' }, format: { style: 'currency', currency: 'USD', compact: true } },
        { id: 'orders', title: 'Orders', type: 'number', measure: { fn: 'count' } },
        { id: 'avg_order', title: 'Average order', type: 'number', measure: { fn: 'avg', field: 'data_amount' } },
        { id: 'largest', title: 'Largest order', type: 'number', measure: { fn: 'max', field: 'data_amount' } },
        { id: 'by_month', title: 'Revenue by month', type: 'area', dimension: { field: 'data_order_date', bucket: 'month' }, measure: { fn: 'sum', field: 'data_amount' } },
        { id: 'by_region', title: 'Revenue by region', type: 'column', dimension: { field: 'data_region' }, measure: { fn: 'sum', field: 'data_amount' } },
        { id: 'by_line', title: 'Revenue by product line', type: 'donut', dimension: { field: 'data_product_line' }, measure: { fn: 'sum', field: 'data_amount' } },
      ],
    },
  }
  const report = await upsert(api, 'report', '/reports', body.name, () => api('POST', '/reports', body),
    (found) => api('PATCH', `/reports/${found.id}`, { description: body.description, config: body.config }))
  state.sales_report_id = report.id
}

async function seedPeople(api: Api) {
  const role = await upsert(api, 'role', '/roles', 'Finance approver',
    () => api('POST', '/roles', {
      name: 'Finance approver', description: 'Approves vendor invoices and views finance workflows and reports',
      permissions: ['tasks.view_own', 'tasks.view_all', 'tasks.complete', 'tasks.redirect', 'workflows.view', 'workflows.view_runs', 'reports.view', 'data.view'],
    }))
  state.role_id = role.id
  const team = await upsert(api, 'team', '/teams', 'Accounts payable',
    () => api('POST', '/teams', { name: 'Accounts payable', description: 'Vendor invoices, payments and supplier queries' }))
  state.team_id = team.id
  try { await api('PUT', `/teams/${team.id}/members/${state.user_id}`, { role: 'lead' }) } catch (e) { log(`team member: ${(e as Error).message}`) }
  const procurement = await upsert(api, 'team', '/teams', 'Procurement',
    () => api('POST', '/teams', { name: 'Procurement', description: 'Purchase orders, supplier onboarding and contracts' }))
  state.procurement_team_id = procurement.id
  try { await api('PUT', `/teams/${procurement.id}/members/${state.user_id}`, { role: 'member' }) } catch (e) { log(`team member: ${(e as Error).message}`) }
  const invites = items(await api('GET', '/invitations?limit=100'))
  if (!invites.some((i) => i.email === 'nina@northwind.example')) {
    try {
      await api('POST', '/invitations', { email: 'nina@northwind.example', role: 'member' })
      log('invitation sent to nina@northwind.example')
    } catch (e) { log(`invitation: ${(e as Error).message}`) }
  }
}

async function seedLogDestinations(api: Api) {
  const splunk = await upsert(api, 'log destination', '/log-destinations', 'Splunk (SOC)',
    () => api('POST', '/log-destinations', {
      name: 'Splunk (SOC)', type: 'splunk_hec',
      config: { url: `${MOCK_URL}/services/collector/event`, index: 'usertasks', sourcetype: 'usertasks:event', source: 'northwind-trading' },
      credentials: { token: FAKE_TOKEN },
      filters: {}, start_from: 'now',
    }))
  const hook = await upsert(api, 'log destination', '/log-destinations', 'Ops webhook',
    () => api('POST', '/log-destinations', {
      name: 'Ops webhook', type: 'webhook',
      config: { url: `${MOCK_URL}/hooks/ops-events` },
      credentials: { signing_secret: 'whsec_' + '0'.repeat(32) },
      filters: { categories: ['workflow', 'integration'], min_severity: 'info' }, start_from: 'now',
    }))
  state.splunk_destination_id = splunk.id
  state.webhook_destination_id = hook.id
}

/**
 * "Purchase request": the showcase for the designer shots. Four swimlanes
 * (one per team), two sections, a condition, user tasks with labelled
 * outcomes, a parallel block and a loop, laid out by hand so the whole flow
 * fits one screen at about 55%.
 */
async function seedPurchaseWorkflow(api: Api, ids: { getVendor: string; table: string; template: string }) {
  // Hand layout on the 20 px grid: each lane reads left to right, the flow
  // drops into the next lane (cards are 224 × 88; columns 280 apart).
  const C = [200, 480, 760, 1040, 1320] // clear of the lane labels on the left
  const lanes = [
    { id: 'lane-intake', label: 'Requester · intake', color: '#3B82F6', y: 160, height: 260 },
    { id: 'lane-manager', label: 'Department manager', color: '#8B5CF6', y: 440, height: 200 },
    { id: 'lane-finance', label: 'Finance', color: '#F59E0B', y: 660, height: 340 },
    { id: 'lane-procurement', label: 'Procurement', color: '#10B981', y: 1020, height: 380 },
  ]
  const at = (col: number, y: number) => ({ x: C[col], y })
  const userTaskBase = (title: string, description: string) => ({
    task_title: title,
    task_description: description,
    task_priority: 'high',
    due_date_mode: 'relative', due_offset_amount: 2, due_offset_unit: 'days',
    assignment_type: 'multiple',
    queue_behaviour: 'queue',
    reminders: [{ offset_minutes: 1440 }],
  })
  const nodes: any[] = [
    { id: 'trigger', type: 'webhook_received', label: 'Purchase request submitted', position: at(0, 20), config: {} },
    // Lane 1: intake — a section that checks the request.
    { id: 'sec-check', type: 'section_group', label: 'Check the request', position: { x: 180, y: 210 }, config: { width: 824, height: 180, color: '#3B82F6' }, collapsed: false },
    { id: 'title', type: 'set_title', label: 'Set title', sectionId: 'sec-check', position: at(0, 270), config: { title: 'PR {{request_number}} · {{vendor_name}} · USD {{=FORMAT_NUMBER(amount, 2)}}' } },
    {
      id: 'vendor', type: 'call_reference', label: 'Get vendor', sectionId: 'sec-check', position: at(1, 270),
      config: { reference_id: ids.getVendor, input_mappings: { vendor_id: '{{vendor_id}}' }, output_mappings: { name: { enabled: true, variableName: 'vendor_name' }, risk: { enabled: true, variableName: 'vendor_risk' }, category: { enabled: true, variableName: 'vendor_category' }, iban: { enabled: true, variableName: 'vendor_iban' } } },
    },
    {
      id: 'policy', type: 'decision_table', label: 'Approval policy', sectionId: 'sec-check', position: at(2, 270),
      config: { decision_table_id: ids.table, input_mappings: { amount: '{{amount}}', vendor_risk: '{{vendor_risk}}', category: '{{vendor_category}}' } },
    },
    // Lane 2: the requester's manager.
    {
      id: 'needs_manager', type: 'condition', label: 'Over USD 5,000?', position: at(2, 490),
      config: { branches: [{ label: 'Over USD 5,000', logic: 'and', rules: [{ field: '{{amount}}', operator: 'greater_than_or_equal', value: '5000' }] }], has_else: true },
    },
    {
      id: 'manager', type: 'user_task', label: 'Manager approval', position: at(3, 490),
      config: {
        ...userTaskBase('Approve purchase request {{request_number}} — {{vendor_name}}', '{{requester_name}} wants to buy {{description}} from {{vendor_name}} for USD {{=FORMAT_NUMBER(amount, 2)}}. Check it is in your budget and needed this quarter.'),
        assignees: [{ type: 'user', id: state.user_id, name: DEMO.name }], assignees_mode: 'claim',
        outcomes: ['Approved', 'Rejected'],
        fields: [{ key: 'comment', label: 'Comment', type: 'text', placeholder: 'Why approve or reject' }],
      },
    },
    // Lane 3: finance — two checks in parallel, then the finance approval.
    { id: 'checks', type: 'parallel', label: 'Run finance checks', position: at(2, 710), config: { mode: 'parallel', branches: [{ label: 'Budget', order: 0 }, { label: 'Bank details', order: 1 }] } },
    {
      id: 'budget', type: 'http_request', label: 'Check budget', position: at(1, 880),
      config: { method: 'GET', url: `${MOCK_URL}/budgets/{{cost_centre}}?amount={{amount}}`, output_var: 'budget' },
    },
    {
      id: 'iban', type: 'http_request', label: 'Verify bank details', position: at(2, 880),
      config: { method: 'GET', url: `${MOCK_URL}/vendors/{{vendor_id}}`, output_var: 'bank' },
    },
    {
      id: 'finance', type: 'user_task', label: 'Finance approval', position: at(3, 710),
      config: {
        ...userTaskBase('Finance approval: {{request_number}} — {{vendor_name}} (USD {{=FORMAT_NUMBER(amount, 2)}})', 'Policy rule "{{rule_label}}" needs {{approver_level}} sign-off. Budget left on {{cost_centre}}: USD {{budget.remaining}}.'),
        assignees: [{ type: 'team', id: state.team_id, name: 'Accounts payable' }], assignees_mode: 'claim',
        outcomes: ['Approved', 'Rejected'],
        escalation_enabled: true, escalation_type: 'manager', escalate_after_minutes: 2880,
        fields: [
          { key: 'amount', label: 'Approved amount (USD)', type: 'number', required: true, default: '{{amount}}' },
          { key: 'cost_centre', label: 'Cost centre', type: 'choice', required: true, options: ['CC-100 Operations', 'CC-200 Sales', 'CC-300 IT', 'CC-400 Facilities'] },
          { key: 'comment', label: 'Comment', type: 'text', placeholder: 'Reason for approving or rejecting' },
        ],
      },
    },
    // Lane 4: procurement — a section that raises the PO (loop over the lines).
    { id: 'sec-po', type: 'section_group', label: 'Raise the purchase order', position: { x: 460, y: 1050 }, config: { width: 544, height: 320, color: '#10B981' }, collapsed: false },
    { id: 'lines', type: 'loop', label: 'Each line item', sectionId: 'sec-po', position: at(1, 1110), config: { items: '{{line_items}}', item_var: 'line', index_var: 'line_no' } },
    { id: 'po_line', type: 'log', label: 'Add PO line', sectionId: 'sec-po', position: at(2, 1110), config: { message: 'PO line {{line_no}}: {{line.qty}} × {{line.sku}} at USD {{line.unit_price}}', level: 'info' } },
    { id: 'email_po', type: 'send_email', label: 'Email PO to vendor', sectionId: 'sec-po', position: at(1, 1250), onError: 'continue', config: { to: '{{vendor_email}}', email_template_id: ids.template } },
    { id: 'done', type: 'end_workflow', label: 'PO sent', position: at(3, 1250), config: { reason: 'Purchase order for {{request_number}} sent' } },
    { id: 'tell', type: 'send_email', label: 'Tell the requester', position: at(4, 1110), onError: 'continue', config: { to: '{{requester_email}}', subject: 'Purchase request {{request_number}} was not approved', body: '{{task_data.comment}}' } },
    { id: 'rejected', type: 'end_workflow', label: 'Rejected', position: at(4, 1250), config: { reason: 'Purchase request {{request_number}} rejected' } },
  ]
  const edges: any[] = [
    { id: 'e-trigger-title', source: 'trigger', target: 'title' },
    { id: 'e-title-vendor', source: 'title', target: 'vendor' },
    { id: 'e-vendor-policy', source: 'vendor', target: 'policy' },
    { id: 'e-policy-cond', source: 'policy', target: 'needs_manager' },
    { id: 'e-cond-yes', source: 'needs_manager', target: 'manager', label: 'Over USD 5,000' },
    { id: 'e-cond-else', source: 'needs_manager', target: 'checks', label: 'Else' },
    { id: 'e-mgr-ok', source: 'manager', target: 'checks', label: 'Approved' },
    { id: 'e-mgr-no', source: 'manager', target: 'tell', label: 'Rejected' },
    { id: 'e-par-budget', source: 'checks', target: 'budget', label: 'Budget' },
    { id: 'e-par-iban', source: 'checks', target: 'iban', label: 'Bank details' },
    { id: 'e-par-done', source: 'checks', target: 'finance', label: 'Done' },
    { id: 'e-fin-ok', source: 'finance', target: 'lines', label: 'Approved' },
    { id: 'e-fin-no', source: 'finance', target: 'tell', label: 'Rejected' },
    { id: 'e-loop-body', source: 'lines', target: 'po_line', label: 'Each Item' },
    { id: 'e-loop-done', source: 'lines', target: 'email_po', label: 'Done' },
    { id: 'e-po-done', source: 'email_po', target: 'done' },
    { id: 'e-tell-end', source: 'tell', target: 'rejected' },
  ]
  const swimlanes = lanes
  const user_variables = [
    { id: 'v-req-no', name: 'request_number', type: 'string', defaultValue: '', description: 'Purchase request number (PR-…)' },
    { id: 'v-vendor', name: 'vendor_id', type: 'string', defaultValue: '', description: 'ERP vendor id (V-1001…)' },
    { id: 'v-amount', name: 'amount', type: 'number', defaultValue: '0', description: 'Total in USD' },
    { id: 'v-desc', name: 'description', type: 'string', defaultValue: '', description: 'What is being bought' },
    { id: 'v-cc', name: 'cost_centre', type: 'string', defaultValue: 'CC-100', description: 'Cost centre to charge' },
    { id: 'v-lines', name: 'line_items', type: 'array', defaultValue: '[]', description: 'Lines: sku, qty, unit_price' },
    { id: 'v-req-name', name: 'requester_name', type: 'string', defaultValue: '', description: 'Who raised the request' },
    { id: 'v-req-email', name: 'requester_email', type: 'string', defaultValue: '', description: 'Requester email' },
  ]
  state.purchase_workflow_id = await upsertWorkflow(api, 'Purchase request', {
    description: 'Check the request, route it through the manager and finance, then raise and send the purchase order.',
    trigger_type: 'webhook_received', tags: ['procurement', 'finance'],
    nodes, edges, user_variables, swimlanes,
  }, 'Lanes per team; finance checks in parallel')
}

// ─── Runs ───

async function cron(path: string, method = 'POST') {
  const res = await fetch(`${APP_URL}${path}`, { method, headers: { authorization: `Bearer ${CRON_SECRET}`, 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined })
  const text = await res.text()
  if (!res.ok) throw new Error(`${path} → ${res.status} ${text.slice(0, 200)}`)
  try { return JSON.parse(text) } catch { return text }
}

export async function drainQueue(rounds = 6) {
  for (let i = 0; i < rounds; i++) {
    const r = await cron('/api/workflows/process')
    if (!r?.processed && !r?.more) break
    await sleep(500)
  }
}

export async function ship(times = 2) {
  for (let i = 0; i < times; i++) await cron('/api/cron/ship-events?budget_ms=4000')
}

async function seedRuns(api: Api) {
  const existing = items(await api('GET', `/workflows/runs?workflow_id=${state.workflow_id}&limit=100`))
  if (existing.length > 0 && !process.argv.includes('--more-runs')) {
    log(`runs exist (${existing.length}); pass --more-runs to start another batch`)
    return
  }
  if (!CRON_SECRET) throw new Error('CRON_SECRET must be set to drive the queue processor')
  const started: string[] = []
  for (const vars of INVOICES) {
    const res = await api('POST', '/workflows/start', { workflow_id: state.workflow_id, variables: vars, async: true })
    started.push(res?.run_id ?? res?.queue_id ?? res?.id ?? JSON.stringify(res))
    await sleep(300)
  }
  log(`started ${started.length} invoice runs`)
  // The V-1099 vendor lookup hangs past the engine's 30 s HTTP timeout.
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline) {
    await drainQueue(3)
    const runs = items(await api('GET', `/workflows/runs?workflow_id=${state.workflow_id}&limit=100`))
    const busy = runs.filter((r) => ['pending', 'queued', 'running'].includes(r.status))
    if (runs.length >= INVOICES.length && busy.length === 0) break
    await sleep(3000)
  }
  // Approve one waiting invoice and reject another so both outcome paths have history.
  const tasks = items(await api('GET', '/tasks?is_workflow_task=true&limit=100')).filter((t) => t.status !== 'completed' && /^Approve invoice/.test(t.title))
  const pick = (inv: string) => tasks.find((t) => t.title.includes(inv))
  const approve = pick('INV-24018')
  const reject = pick('INV-24022')
  if (approve) {
    await api('POST', `/tasks/${approve.id}/action`, { action: 'complete', outcome: 'Approved', values: { amount: 8950, cost_centre: 'CC-100 Operations', comment: 'Matches PO-7781, goods received.' } })
    log(`approved task ${approve.id}`)
  }
  if (reject) {
    await api('POST', `/tasks/${reject.id}/action`, { action: 'complete', outcome: 'Rejected', values: { amount: 4200, cost_centre: 'CC-300 IT', comment: 'Duplicate of INV-23988 — already paid.' } })
    log(`rejected task ${reject.id}`)
  }
  await sleep(1000)
  await drainQueue(4)
}

/** Two vendor-onboarding requests (medium priority → they wait in the Task Queue for acceptance). */
async function seedOnboardingRuns(api: Api) {
  const existing = items(await api('GET', `/workflows/runs?workflow_id=${state.onboarding_workflow_id}&limit=100`))
  if (existing.length > 0) return
  for (const vendor_name of ['Northwind Packaging Ltd', 'Blue Yonder Airlines']) {
    await api('POST', '/workflows/start', { workflow_id: state.onboarding_workflow_id, variables: { vendor_name }, async: true })
  }
  await drainQueue(3)
  log('started 2 vendor onboarding runs')
}

/**
 * Publish v2 of "Vendor onboarding" (adds a sanctions screening step after
 * the review) once its runs wait on v1, so the live-instance migration
 * screenshots have instances on an older version. Skipped when v2 exists.
 */
async function seedOnboardingV2(api: Api) {
  const id = state.onboarding_workflow_id
  const def = await api('GET', `/workflows/${id}/definition`)
  if ((def?.nodes ?? []).some((n: any) => n.id === 'screen')) return
  const nodes = (def.nodes as any[]).map((n) => n.id === 'add' ? { ...n, position: { ...n.position, y: ROW(4) } } : n)
  nodes.push({ id: 'screen', type: 'log', label: 'Sanctions screening', position: { x: COL.mid, y: ROW(3) }, config: { message: 'Screened {{vendor_name}} against sanctions lists' } })
  const edges = (def.edges as any[]).filter((e) => !(e.source === 'review' && e.target === 'add'))
  edges.push({ id: 'e3', source: 'review', target: 'screen', label: 'Approve' }, { id: 'e4', source: 'screen', target: 'add' })
  await api('PATCH', `/workflows/${id}`, { nodes, edges })
  await api('POST', `/workflows/${id}/publish`, { notes: 'Add sanctions screening before the vendor master' })
  log('published Vendor onboarding v2 (sanctions screening); its runs stay on v1')
}

/** Document actions for the /documents shots: read an Excel workbook, and compare two contract versions. */
async function seedDocumentWorkflows(api: Api, ids: { template: string }) {
  const X = 400
  state.orders_workflow_id = await upsertWorkflow(api, 'Orders import', {
    description: 'Read the uploaded orders workbook and log each order line.',
    trigger_type: 'webhook_received', tags: ['documents', 'orders'],
    user_variables: [{ id: 'orders_file', name: 'orders_file', type: 'string', defaultValue: '', description: 'Orders workbook (.xlsx)', required: true }],
    nodes: [
      { id: 'trigger', type: 'webhook_received', label: 'Orders received', position: { x: X, y: 20 }, config: {} },
      { id: 'read', type: 'doc_read', label: 'Read the orders workbook', position: { x: X, y: 180 }, config: { source: '{{orders_file}}', sheet: 'Orders', header_row: 'first', include_tables: true, output_var: 'orders' } },
      { id: 'each', type: 'loop', label: 'Each order', position: { x: X, y: 360 }, config: { items: '{{orders_rows}}', item_var: 'item', index_var: 'index' } },
      { id: 'log', type: 'log', label: 'Log the order', position: { x: X + 300, y: 520 }, config: { message: 'Order {{item.OrderID}}: {{item.Customer}} ordered {{item.Qty}} × {{item.Product}} at USD {{item.UnitPrice}}', level: 'info' } },
      { id: 'summary', type: 'log', label: 'Summary', position: { x: X, y: 540 }, config: { message: 'Imported {{orders.metadata.rows}} orders from {{orders.metadata.sheets}} sheets', level: 'info' } },
    ],
    edges: [
      { id: 'e1', source: 'trigger', target: 'read' }, { id: 'e2', source: 'read', target: 'each' },
      { id: 'e3', source: 'each', target: 'log', label: 'Each Item' }, { id: 'e4', source: 'each', target: 'summary', label: 'Done' },
    ],
  }, 'Initial version')
  state.compare_workflow_id = await upsertWorkflow(api, 'Contract review — compare versions', {
    description: 'Compare the revised supplier contract with the signed one and email the redline to Legal.',
    trigger_type: 'webhook_received', tags: ['documents', 'legal'],
    user_variables: [
      { id: 'contract_v1', name: 'contract_v1', type: 'string', defaultValue: '', description: 'Original contract (.docx)', required: true },
      { id: 'contract_v2', name: 'contract_v2', type: 'string', defaultValue: '', description: 'Revised contract (.docx)', required: true },
    ],
    nodes: [
      { id: 'trigger', type: 'webhook_received', label: 'Revision uploaded', position: { x: X, y: 20 }, config: {} },
      { id: 'compare', type: 'doc_compare', label: 'Compare contract versions', position: { x: X, y: 180 }, config: { original: '{{contract_v1}}', revised: '{{contract_v2}}', mode: 'words', ignore_whitespace: true, redline: 'docx', output_var: 'comparison' } },
      { id: 'email', type: 'send_email', label: 'Email the redline', position: { x: X, y: 380 }, onError: 'continue', config: { to: 'legal@northwind.example', subject: 'Redline: supplier agreement v1 → v2', body: '{{comparison_html}}' } },
    ],
    edges: [{ id: 'e1', source: 'trigger', target: 'compare' }, { id: 'e2', source: 'compare', target: 'email' }],
  }, 'Initial version')
  void ids
}

/**
 * Media steps for the /media shots: two provider integrations (inserted with
 * the service role — the public API only creates REST / OData / webhook /
 * database integrations; the keys are placeholders, nothing is ever called)
 * and two workflows, an ID photo check and a support call recording.
 */
async function seedMediaWorkflows(api: Api, ids: { template: string }) {
  const { createClient } = requireTool('@supabase/supabase-js')
  const sb = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
  const provider = async (name: string, type: string) => {
    const { data: found } = await sb.from('integrations').select('id').eq('tenant_id', state.tenant_id).eq('type', type).maybeSingle()
    if (found) return found.id as string
    const { data, error } = await sb.from('integrations').insert({ tenant_id: state.tenant_id, name, type, config: { auth_type: 'api_key', auth_config: { api_key: FAKE_TOKEN } }, created_by: state.user_id, tags: ['media'] }).select('id').single()
    if (error) throw new Error(`media provider ${name}: ${error.message}`)
    log(`media provider "${name}" created`)
    return data.id as string
  }
  const gemini = await provider('Google Gemini', 'google_gemini')
  const deepgram = await provider('Deepgram', 'deepgram')
  const X = 400
  state.photo_workflow_id = await upsertWorkflow(api, 'ID photo check', {
    description: 'Describe an uploaded ID photo, blur the face and ID numbers, and email the redacted copy.',
    trigger_type: 'webhook_received', tags: ['media', 'compliance'],
    user_variables: [{ id: 'id_photo', name: 'id_photo', type: 'string', defaultValue: '', description: 'ID photo (image file)', required: true }],
    nodes: [
      { id: 'trigger', type: 'webhook_received', label: 'Photo uploaded', position: { x: X, y: 20 }, config: {} },
      { id: 'analyze', type: 'media_analyze_image', label: 'Analyze the photo', position: { x: X, y: 180 }, config: { integration_id: gemini, source: '{{id_photo}}', features: ['description', 'labels', 'text', 'faces'], output_var: 'photo' } },
      { id: 'redact', type: 'media_redact_image', label: 'Blur face and ID numbers', position: { x: X, y: 360 }, config: { integration_id: gemini, source: '{{id_photo}}', mode: 'redact', targets: ['faces', 'text_pii'], style: 'blur', output_format: 'same', output_var: 'redacted_image' } },
      { id: 'email', type: 'send_email', label: 'Email the redacted copy', position: { x: X, y: 540 }, onError: 'continue', config: { to: 'ada@northwind.example', subject: 'Redacted ID photo', body: '{{photo.description}}' } },
    ],
    edges: [{ id: 'e1', source: 'trigger', target: 'analyze' }, { id: 'e2', source: 'analyze', target: 'redact' }, { id: 'e3', source: 'redact', target: 'email' }],
  }, 'Initial version')
  state.call_workflow_id = await upsertWorkflow(api, 'Support call recording', {
    description: 'Transcribe a support call, bleep the card numbers and email the transcript.',
    trigger_type: 'webhook_received', tags: ['media', 'support'],
    user_variables: [{ id: 'recording', name: 'recording', type: 'string', defaultValue: '', description: 'Call recording (audio or video)', required: true }],
    nodes: [
      { id: 'trigger', type: 'webhook_received', label: 'Call recorded', position: { x: X, y: 20 }, config: {} },
      { id: 'transcribe', type: 'media_transcribe', label: 'Transcribe the call', position: { x: X, y: 180 }, config: { integration_id: deepgram, source: '{{recording}}', diarize: true, word_timestamps: false, formats: ['srt', 'txt'], run_mode: 'auto', output_var: 'transcript' } },
      { id: 'bleep', type: 'media_redact_video', label: 'Bleep card numbers', position: { x: X, y: 360 }, config: { transcribe_integration_id: deepgram, source: '{{recording}}', targets: [], audio: 'bleep', transcript: '{{transcript}}', output_var: 'redacted_video' } },
      { id: 'email', type: 'send_email', label: 'Email the transcript', position: { x: X, y: 540 }, onError: 'continue', config: { to: 'support-leads@northwind.example', subject: 'Call transcript', body: '{{transcript.text}}' } },
    ],
    edges: [{ id: 'e1', source: 'trigger', target: 'transcribe' }, { id: 'e2', source: 'transcribe', target: 'bleep' }, { id: 'e3', source: 'bleep', target: 'email' }],
  }, 'Initial version')
  void ids
}

/** One "Purchase request" run taken all the way through (manager and finance approve) for the process-view shot. */
async function seedPurchaseRun(api: Api) {
  const id = state.purchase_workflow_id
  const runs = items(await api('GET', `/workflows/runs?workflow_id=${id}&limit=50`))
  const done = runs.find((r) => r.status === 'completed')
  if (done) { state.purchase_run_id = done.id; return }
  const variables = {
    request_number: 'PR-2041', vendor_id: 'V-1006', amount: 18400, description: '40 developer laptops and docks', cost_centre: 'CC-300',
    line_items: [{ sku: 'LAP-14-PRO', qty: 40, unit_price: 410 }, { sku: 'DOCK-USB-C', qty: 40, unit_price: 50 }],
    requester_name: 'Nina Patel', requester_email: 'nina@northwind.example',
  }
  await api('POST', '/workflows/start', { workflow_id: id, variables, async: true })
  for (const step of ['Approve purchase request', 'Finance approval']) {
    let task: any = null
    for (let i = 0; i < 15 && !task; i++) {
      await drainQueue(2)
      task = items(await api('GET', '/tasks?is_workflow_task=true&limit=100')).find((t) => t.status !== 'completed' && t.title?.startsWith(step) && t.title.includes('PR-2041'))
      if (!task) await sleep(1000)
    }
    if (!task) throw new Error(`Purchase request run: no "${step}" task`)
    await api('POST', `/tasks/${task.id}/action`, { action: 'complete', outcome: 'Approved', values: step === 'Finance approval' ? { amount: 18400, cost_centre: 'CC-300 IT', comment: 'Within the IT refresh budget.' } : { comment: 'Needed for the Q1 hires.' } })
    log(`purchase request: ${step} approved`)
  }
  for (let i = 0; i < 10; i++) {
    await drainQueue(2)
    const run = items(await api('GET', `/workflows/runs?workflow_id=${id}&limit=50`)).find((r) => /PR-2041/.test(r.title ?? ''))
    if (run && !['pending', 'queued', 'running'].includes(run.status)) { state.purchase_run_id = run.id; log(`purchase request run ${run.status}`); break }
    await sleep(1000)
  }
}

// ─── Shots added Dec 2026: colleagues, Agent, connectors, sharing, task rules, objects ───

function serviceDb() {
  const { createClient } = requireTool('@supabase/supabase-js')
  return createClient(process.env.NEXT_PUBLIC_SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false, autoRefreshToken: false } })
}

/** Fictional colleagues (the public API invites people but cannot create signed-up members). */
const COLLEAGUES = [
  { key: 'priya', name: 'Priya Shah', email: 'priya@northwind.example', title: 'Finance manager', department: 'Finance', team: 'ap' },
  { key: 'marcus', name: 'Marcus Chen', email: 'marcus@northwind.example', title: 'Accounts payable specialist', department: 'Finance', team: 'ap' },
  { key: 'jordan', name: 'Jordan Lee', email: 'jordan@northwind.example', title: 'Financial controller', department: 'Finance', team: 'ap' },
  { key: 'elena', name: 'Elena Torres', email: 'elena@northwind.example', title: 'Procurement lead', department: 'Procurement', team: 'procurement' },
  { key: 'sam', name: 'Sam Okafor', email: 'sam@northwind.example', title: 'Buyer', department: 'Procurement', team: 'procurement' },
] as const

/**
 * Colleagues who report to Ada (My team, task rules, sharing): auth user +
 * membership (title, department, manager) + Member role, with the service
 * role like the tenant bootstrap (scripts/seed/local-fixture.ts does the same).
 */
async function seedColleagues(api: Api) {
  const sb = serviceDb()
  const { data: roles } = await sb.from('roles').select('id, slug').eq('tenant_id', state.tenant_id).eq('is_system', true)
  const memberRole = (roles ?? []).find((r: any) => r.slug === 'member')?.id
  const ids: Record<string, string> = {}
  await sb.from('user_memberships').update({ job_title: 'Finance director', department: 'Finance', profile_source: 'manual' }).eq('user_id', state.user_id).eq('tenant_id', state.tenant_id)
  for (const p of COLLEAGUES) {
    const { data: existing } = await sb.from('users').select('id').eq('email', p.email).maybeSingle()
    let id = existing?.id as string | undefined
    if (!id) {
      const { data, error } = await sb.auth.admin.createUser({ email: p.email, password: DEMO.password, email_confirm: true, user_metadata: { display_name: p.name } })
      if (error || !data.user) throw new Error(`colleague ${p.email}: ${error?.message}`)
      id = data.user.id as string
      log(`colleague ${p.name} created`)
    }
    ids[p.key] = id
    await sb.from('users').upsert({ id, email: p.email, display_name: p.name, tenant_id: state.tenant_id, current_tenant_id: state.tenant_id, role: 'member', manager_id: state.user_id }, { onConflict: 'id' })
    await sb.from('user_memberships').delete().eq('user_id', id).neq('tenant_id', state.tenant_id)
    await sb.from('user_roles').delete().eq('user_id', id).neq('tenant_id', state.tenant_id)
    const membership = {
      user_id: id, tenant_id: state.tenant_id, role: 'member', is_active: true, is_home: true, job_title: p.title, department: p.department,
      profile_source: 'manual', manager_user_id: state.user_id, manager_source: 'manual',
    }
    const { data: m } = await sb.from('user_memberships').select('id').eq('user_id', id).eq('tenant_id', state.tenant_id).maybeSingle()
    const { error: mErr } = m ? await sb.from('user_memberships').update(membership).eq('id', m.id) : await sb.from('user_memberships').insert(membership)
    if (mErr) throw new Error(`membership ${p.email}: ${mErr.message}`)
    const { data: hasRole } = await sb.from('user_roles').select('id').eq('user_id', id).eq('tenant_id', state.tenant_id).maybeSingle()
    if (!hasRole && memberRole) await sb.from('user_roles').insert({ tenant_id: state.tenant_id, user_id: id, role_id: memberRole })
    const team = p.team === 'ap' ? state.team_id : state.procurement_team_id
    try { await api('PUT', `/teams/${team}/members/${id}`, { role: 'member' }) } catch (e) { log(`team member ${p.name}: ${(e as Error).message}`) }
  }
  // Ada is not on the Procurement team itself in the org view: she leads Accounts payable.
  state.colleague_ids = ids
}

/** Settings → Agent: the scripted demo model in mock-agent.mjs (OpenAI-compatible, placeholder key). */
async function seedAgentSettings() {
  const sb = serviceDb()
  const { encryptSecret } = await import('../../lib/secret-crypto')
  const { normalizeAgentSettings, storedAgentSettings } = await import('../../lib/assistants/config')
  const key = 'sk-demo-0000000000000000'
  const { error } = await sb.from('assistant_settings').upsert({
    tenant_id: state.tenant_id, provider: 'other', key_source: 'key', base_url: `${MOCK_URL}/v1`, model: 'northwind-demo',
    api_key: encryptSecret(key), key_last4: key.slice(-4), updated_by: state.user_id,
    capabilities: storedAgentSettings(normalizeAgentSettings({ enabled: true, dictation: { enabled: false } })),
  }, { onConflict: 'tenant_id' })
  if (error) throw new Error(`assistant settings: ${error.message}`)
  log('Agent → scripted demo model (mock-agent.mjs)')
}

/** "Expense claim": the form the Agent fills in and edits (assistant-form*, assistant-designer) and the free-text lookup shot. */
async function seedExpenseForm(api: Api) {
  const fields = [
    { key: 'full_name', label: 'Your name', type: 'text', required: true },
    { key: 'email', label: 'Work email', type: 'email', required: true },
    { key: 'expense_date', label: 'Date of expense', type: 'date', required: true },
    { key: 'category', label: 'Category', type: 'choice', required: true, options: ['Travel', 'Meals', 'Accommodation', 'Supplies', 'Training'] },
    {
      key: 'merchant', label: 'Merchant', type: 'lookup', placeholder: 'Search vendors or type a name',
      help_text: 'Pick a vendor, or type the name of one that is not in the list',
      lookup: { source: 'table', table_id: state.data_table_id, search_columns: ['name'], display_columns: ['name'], value_column: 'vendor_id', allow_free_text: true },
    },
    { key: 'amount', label: 'Amount (USD)', type: 'currency', currency: 'USD', required: true },
    { key: 'description', label: 'What was it for?', type: 'textarea', required: true },
    { key: 'cost_centre', label: 'Cost centre', type: 'choice', options: ['CC-100 Operations', 'CC-200 Sales', 'CC-300 IT', 'CC-400 Facilities'] },
    { key: 'course', label: 'Course name', type: 'text', placeholder: 'As it appears on the invoice' },
    { key: 'receipt', label: 'Receipt', type: 'attachments' },
    { key: 'justification', label: 'Why was this needed?', type: 'textarea' },
  ]
  // The Rules tab shot (forms-rules): show / hide on a choice and an amount, and a check before submit.
  const rules = [
    {
      id: 'training_course', name: 'Training needs the course name', event: 'always',
      if: { match: 'all', conditions: [{ column: 'category', operator: 'neq', value: 'Training' }] },
      then: [{ type: 'show_hide', mode: 'hide', targets: ['field:course'] }],
    },
    {
      id: 'receipt_threshold', name: 'Receipt only for USD 75 or more', event: 'always',
      if: { match: 'any', conditions: [{ column: 'amount', operator: 'lt', value: '75' }, { column: 'amount', operator: 'is_not_set' }] },
      then: [{ type: 'show_hide', mode: 'hide', targets: ['field:receipt'] }],
    },
    {
      id: 'justify_large', name: 'Claims of USD 500 or more need a reason', event: 'before_submit',
      if: { match: 'all', conditions: [{ column: 'amount', operator: 'gte', value: '500' }, { column: 'justification', operator: 'is_not_set' }] },
      then: [{ type: 'field_error', field: 'justification', text: 'Claims of USD 500 or more need a reason.' }],
    },
  ]
  const layout = {
    rules,
    rows: [
      { columns: 1, cells: [{ field_key: 'full_name', span: 1 }] },
      { columns: 2, cells: [{ field_key: 'email', span: 1 }, { field_key: 'expense_date', span: 1 }] },
      { columns: 2, cells: [{ field_key: 'category', span: 1 }, { field_key: 'merchant', span: 1 }] },
      { columns: 2, cells: [{ field_key: 'amount', span: 1 }, { field_key: 'cost_centre', span: 1 }] },
      { columns: 1, cells: [{ field_key: 'description', span: 1 }] },
      { columns: 1, cells: [{ field_key: 'course', span: 1 }] },
      { columns: 2, cells: [{ field_key: 'receipt', span: 1 }, { field_key: 'justification', span: 1 }] },
    ],
  }
  const body = { name: 'Expense claim', description: 'Claim back a business expense', tags: ['finance'], fields, layout, available_in_menu: true }
  const form = await upsert(api, 'form', '/forms', body.name, () => api('POST', '/forms', body),
    (existing) => (existing.field_count === fields.length ? Promise.resolve() : api('PATCH', `/forms/${existing.id}`, { fields, layout })))
  state.expense_form_id = form.id
  state.expense_form_fields = fields
}

/** GitHub and AWS connectors with placeholder credentials (never real ones; nothing is called). */
async function seedConnectors(api: Api) {
  const existing = items(await api('GET', '/connectors'))
  const ensure = async (key: string, body: any) => {
    const found = existing.find((c) => c.connector_key === key || c.key === key)
    if (found) return found
    const created = await api('POST', '/connectors', { connector_key: key, ...body })
    log(`connector ${key} created (${created?.references_created ?? 0} references)`)
    return created?.connector ?? created
  }
  const github = await ensure('github', {
    display_name: 'GitHub (northwind-trading)',
    config: { owner: 'northwind-trading', repo: 'service-template', org: 'northwind-trading' },
    credentials: { auth_mode: 'pat', token: 'github_pat_' + '0'.repeat(40) },
  })
  state.github_connector_id = github?.id
  const aws = await ensure('aws', {
    display_name: 'AWS (production account)',
    config: { region: 'us-west-2' },
    credentials: { access_key_id: 'AKIA' + '0'.repeat(16), secret_access_key: '0'.repeat(40) },
  }).catch((e) => { log(`aws connector: ${(e as Error).message}`); return null })
  state.aws_connector_id = aws?.id
  // A model connection for workflow agents: the scripted demo model (nothing leaves the machine).
  const model = await ensure('openai_compatible', {
    display_name: 'Northwind model gateway',
    config: { base_url: `${MOCK_URL}/v1`, default_model: 'northwind-demo' },
    credentials: { api_key: 'sk-demo-0000000000000000' },
  }).catch((e) => { log(`model connector: ${(e as Error).message}`); return null })
  state.model_connector_id = model?.id

  // "GitHub issue triage": reference tools of every risk — read, write (approval on) and destructive (always approved).
  if (state.github_connector_id) {
    const detail = await api('GET', `/connectors/${state.github_connector_id}`)
    const refs: any[] = detail?.references ?? []
    const pick = (suffix: string) => refs.find((r) => String(r.name).endsWith(`: ${suffix}`))
    const tools = [
      ['List Issues', false], ['Get Issue', false], ['Add Labels', true], ['Create Issue Comment', true], ['Delete Branch', true],
    ].map(([name, approval]) => {
      const ref = pick(name as string)
      if (!ref) return null
      const risk = ref.request_config?.risk
      return {
        id: `tool-${String(name).toLowerCase().replace(/[^a-z]+/g, '-')}`, type: 'reference', referenceId: ref.id,
        name: String(name).toLowerCase().replace(/[^a-z0-9]+/g, '_'),
        description: `${ref.description || name}${risk === 'destructive' ? ' (destructive: a person approves every call)' : risk === 'write' ? ' (side-effecting: writes data)' : ''}`,
        inputSchema: [], ...(approval ? { requiresApproval: true } : {}), ...(risk ? { risk } : {}),
      }
    }).filter(Boolean)
    const modelIntegration = model ? (await api('GET', `/connectors/${model.id}`).catch(() => null))?.integration?.id : null
    const body = {
      name: 'GitHub issue triage', description: 'Labels new issues in service-template, asks for missing details and cleans up merged branches.',
      role: 'You triage GitHub issues for the Northwind platform team.',
      task: 'Read each new issue, add the right labels, comment when details are missing, and delete branches whose pull request was merged.',
      boundaries: 'Never close an issue. Ask before anything destructive.',
      tools, integration_id: modelIntegration ?? null, model: 'northwind-demo',
      output_config: { approval: { tools: [], assignee_user_id: null, assignee_team_id: state.team_id ?? null } },
    }
    const agent = await upsert(api, 'agent', '/agents', body.name, () => api('POST', '/agents', body),
      (existing) => (existing.tools?.length === tools.length ? Promise.resolve() : api('PATCH', `/agents/${existing.id}`, { tools })))
    state.github_agent_id = agent.id
  }
}

/** Per-item sharing: the Vendors table is restricted to Accounts payable (edit) and Procurement (view). */
async function seedSharing(api: Api) {
  const grants = items(await api('GET', `/object-permissions?object_type=data_table&object_id=${state.data_table_id}`))
  const grant = async (team: string, rights: Record<string, boolean>) => {
    if (grants.some((g) => g.team_id === team)) return
    await api('POST', '/object-permissions', { object_type: 'data_table', object_id: state.data_table_id, team_id: team, ...rights })
  }
  try {
    await grant(state.team_id, { can_view: true, can_edit: true, can_delete: false, can_execute: false })
    await grant(state.procurement_team_id, { can_view: true, can_edit: false, can_delete: false, can_execute: false })
  } catch (e) { log(`sharing: ${(e as Error).message}`) }
}

/** "Vendor invoices" table + the "Vendors with invoices" object (Integrations → Objects test dialog). */
async function seedObject(api: Api) {
  const table = await upsert(api, 'data table', '/data-tables', 'Vendor invoices', () => api('POST', '/data-tables', {
    name: 'Vendor invoices', description: 'Invoices received from vendors',
    columns: [
      { key: 'invoice_number', name: 'Invoice', type: 'text', required: true },
      { key: 'vendor_id', name: 'Vendor ID', type: 'text', required: true },
      { key: 'amount', name: 'Amount (USD)', type: 'number' },
      { key: 'status', name: 'Status', type: 'select', options: ['Received', 'Approved', 'Paid', 'Rejected'] },
    ],
  }))
  const rows = items(await api('GET', `/data-tables/${table.id}/rows?limit=50`))
  if (!rows.length) {
    const status = ['Paid', 'Approved', 'Received', 'Received', 'Received', 'Rejected', 'Paid', 'Approved']
    await api('POST', `/data-tables/${table.id}/rows`, { rows: INVOICES.map((inv, i) => ({ data: { invoice_number: inv.invoice_number, vendor_id: inv.vendor_id, amount: inv.amount, status: status[i] } })) })
  }
  state.invoices_table_id = table.id
  const obj = await upsert(api, 'object', '/objects', 'Vendors with invoices', () => api('POST', '/objects', {
    name: 'Vendors with invoices', description: 'Each vendor with its invoices (left join on the vendor ID)',
    sources: [
      { source_type: 'table', table_id: state.data_table_id, alias: 'vendors', is_primary: true },
      { source_type: 'table', table_id: table.id, alias: 'invoices', join_type: 'left', join_to_alias: 'vendors', join_on_local: 'vendor_id', join_on_foreign: 'vendor_id' },
    ],
  }))
  state.object_id = obj.id
}

/**
 * "Capital expenditure approval": a User Task for several people (Everyone
 * gets it) decided by task rules — 2 approvals from the finance leads, any
 * rejection from the controller rejects. One run, Priya has approved.
 */
async function seedCapexWorkflow(api: Api) {
  const c = state.colleague_ids ?? {}
  const assignees = [
    { type: 'user', id: state.user_id, name: DEMO.name },
    { type: 'user', id: c.priya, name: 'Priya Shah' },
    { type: 'user', id: c.jordan, name: 'Jordan Lee' },
    { type: 'team', id: state.team_id, name: 'Accounts payable' },
  ]
  const X = 400
  state.capex_workflow_id = await upsertWorkflow(api, 'Capital expenditure approval', {
    description: 'Large purchases need two finance leads; the controller can veto.',
    trigger_type: 'webhook_received', tags: ['finance', 'capex'],
    user_variables: [
      { id: 'v-item', name: 'item', type: 'string', defaultValue: '', description: 'What is being bought' },
      { id: 'v-amount', name: 'amount', type: 'number', defaultValue: '0', description: 'Total in USD' },
      { id: 'v-req', name: 'requester_name', type: 'string', defaultValue: '', description: 'Who asked for it' },
    ],
    nodes: [
      { id: 'trigger', type: 'webhook_received', label: 'Capex request', position: { x: X, y: 20 }, config: {} },
      {
        id: 'approve', type: 'user_task', label: 'Finance leads approve', position: { x: X, y: 180 },
        config: {
          task_title: 'Approve capex: {{item}} (USD {{=FORMAT_NUMBER(amount, 0)}})',
          task_description: '{{requester_name}} wants to buy {{item}} for USD {{=FORMAT_NUMBER(amount, 2)}}. Two finance leads must approve; the controller can reject it on their own.',
          task_priority: 'high', due_date_mode: 'relative', due_offset_amount: 3, due_offset_unit: 'days',
          outcomes: ['Approved', 'Rejected'],
          assignees, assignees_mode: 'everyone',
          task_rules: {
            groups: [
              { id: 'leads', label: 'Finance leads', any_of: [{ type: 'job_title', value: 'Finance', match: 'contains' }] },
              { id: 'controller', label: 'Controller', any_of: [{ type: 'user', id: c.jordan }] },
            ],
            decisions: [
              { outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1, group: 'controller' } },
              { outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2, group: 'leads' } },
            ],
            options: { on_impossible: { action: 'outcome', outcome: 'Rejected' } },
          },
          fields: [{ key: 'comment', label: 'Comment', type: 'textarea', placeholder: 'Why approve or reject' }],
        },
      },
      { id: 'order', type: 'log', label: 'Raise the order', position: { x: X - 160, y: 360 }, config: { message: 'Capex approved: {{item}}' } },
      { id: 'tell', type: 'log', label: 'Tell the requester', position: { x: X + 160, y: 360 }, config: { message: 'Capex rejected: {{item}}', level: 'warn' } },
    ],
    edges: [
      { id: 'e1', source: 'trigger', target: 'approve' },
      { id: 'e2', source: 'approve', target: 'order', label: 'Approved' },
      { id: 'e3', source: 'approve', target: 'tell', label: 'Rejected' },
    ],
  }, 'Two finance leads; controller veto')

  const runs = items(await api('GET', `/workflows/runs?workflow_id=${state.capex_workflow_id}&limit=20`))
  const findTask = async () => items(await api('GET', '/tasks?is_workflow_task=true&limit=200')).find((t) => t.status !== 'completed' && /^Approve capex/.test(t.title ?? ''))
  if (!runs.length) {
    await api('POST', '/workflows/start', { workflow_id: state.capex_workflow_id, variables: { item: 'Warehouse forklift (electric, 2.5 t)', amount: 38500, requester_name: 'Elena Torres' }, async: true })
    let task: any = null
    for (let i = 0; i < 15 && !task; i++) { await drainQueue(2); task = await findTask(); if (!task) await sleep(1000) }
    if (!task) throw new Error('Capex run: no task')
    // Priya approves with a short-lived user key (deleted again, so the API keys shot stays clean).
    const sb = serviceDb()
    const bcrypt = requireTool('bcryptjs')
    const token = 'ut_' + randomBytes(32).toString('hex')
    const { data: keyRow, error } = await sb.from('api_keys').insert({ tenant_id: state.tenant_id, name: 'Screenshots: Priya (temporary)', key_prefix: token.slice(0, 8), key_hash: await bcrypt.hash(token, 10), key_type: 'user', user_id: c.priya, permissions: null, created_by: state.user_id }).select('id').single()
    if (error) throw new Error(`temporary key: ${error.message}`)
    try {
      await makeApi(token)('POST', `/tasks/${task.id}/action`, { action: 'complete', outcome: 'Approved', values: { comment: 'Replaces the leased forklift; budgeted in the Q1 capex plan.' } })
      log('capex: Priya approved')
    } catch (e) { log(`capex response: ${(e as Error).message}`) } finally {
      await sb.from('api_keys').delete().eq('id', keyRow.id)
    }
  }
  state.capex_task_id = (await findTask())?.id
}

/** "Supplier query": one task per colleague, so Tasks → My team has open work to show. */
async function seedTeamTasks(api: Api) {
  const X = 400
  state.query_workflow_id = await upsertWorkflow(api, 'Supplier query', {
    description: 'Route a supplier question to the person who owns it.',
    trigger_type: 'webhook_received', tags: ['finance', 'vendors'],
    user_variables: [
      { id: 'v-vendor', name: 'vendor_name', type: 'string', defaultValue: '', description: 'Vendor' },
      { id: 'v-q', name: 'question', type: 'string', defaultValue: '', description: 'The question' },
      { id: 'v-owner', name: 'owner_email', type: 'string', defaultValue: '', description: 'Who answers it' },
    ],
    nodes: [
      { id: 'trigger', type: 'webhook_received', label: 'Query received', position: { x: X, y: 20 }, config: {} },
      {
        id: 'answer', type: 'user_task', label: 'Answer the query', position: { x: X, y: 180 },
        config: {
          task_title: '{{vendor_name}}: {{question}}', task_priority: 'medium', due_date_mode: 'relative', due_offset_amount: 2, due_offset_unit: 'days',
          outcomes: ['Answered'], assignees: [{ type: 'variable', value: '{{owner_email}}' }], assignees_mode: 'claim',
          fields: [{ key: 'reply', label: 'Reply', type: 'textarea' }],
        },
      },
    ],
    edges: [{ id: 'e1', source: 'trigger', target: 'answer' }],
  }, 'Initial version')
  const runs = items(await api('GET', `/workflows/runs?workflow_id=${state.query_workflow_id}&limit=20`))
  if (runs.length) return
  const queries = [
    ['Fabrikam Logistics', 'Remittance advice for INV-24018', 'marcus@northwind.example'],
    ['Contoso Office Supplies', 'Change of bank details', 'priya@northwind.example'],
    ['Litware Hardware', 'Early payment discount on PO-7790', 'jordan@northwind.example'],
    ['Wide World Importers', 'Re-activate the vendor account', 'elena@northwind.example'],
    ['Proseware Software', 'Licence renewal quote QT-6120', 'sam@northwind.example'],
    ['Adventure Works Catering', 'Duplicate invoice INV-24023?', 'marcus@northwind.example'],
  ]
  for (const [vendor_name, question, owner_email] of queries) {
    await api('POST', '/workflows/start', { workflow_id: state.query_workflow_id, variables: { vendor_name, question, owner_email }, async: true })
  }
  await drainQueue(4)
  log(`started ${queries.length} supplier queries`)
}

/**
 * The gallery's "Training feedback, quiz and certificate" package (public/gallery), installed with the
 * repo's own CLI, for the forms-training-quiz shot. Skipped once its form exists.
 */
async function seedTrainingPackage(api: Api, key: string) {
  const name = 'Training feedback and quiz'
  let form = await findByName(api, '/forms', name)
  if (!form) {
    const { execFileSync } = await import('node:child_process')
    const { ROOT } = await import('./common')
    const file = join(ROOT, 'public', 'gallery', 'training-quiz-certification-1.1.0.utpkg')
    execFileSync(process.execPath, [join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '--tsconfig', join(ROOT, 'packages', 'cli', 'tsconfig.json'), join(ROOT, 'packages', 'cli', 'src', 'bin.ts'),
      'packages', 'install', file, '--keep-incomplete', '--yes'], { env: { ...process.env, USERTASKS_URL: APP_URL, USERTASKS_API_KEY: key, XDG_CONFIG_HOME: join(OUT, 'cli-config') }, stdio: 'ignore' })
    form = await findByName(api, '/forms', name)
    log(`installed the training quiz package (${form?.id ?? 'form not found'})`)
  }
  state.training_form_id = form?.id
}

/**
 * The gallery's "Revenue CRM" showcase app (public/gallery), installed with the repo's own CLI like a
 * customer would, for the homepage Apps tab (apps-revenue-crm.webp). The package brings the app, its
 * forms, workflows, decision tables and fictional sample data (accounts, deals, activities; USD).
 * Skipped once the app exists.
 */
async function seedCrmPackage(api: Api, key: string) {
  const name = 'Revenue CRM'
  let app = await findByName(api, '/apps', name)
  if (!app) {
    const { execFileSync } = await import('node:child_process')
    const { ROOT } = await import('./common')
    const file = join(ROOT, 'public', 'gallery', 'revenue-crm-1.2.0.utpkg')
    execFileSync(process.execPath, [join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs'), '--tsconfig', join(ROOT, 'packages', 'cli', 'tsconfig.json'), join(ROOT, 'packages', 'cli', 'src', 'bin.ts'),
      'packages', 'install', file, '--keep-incomplete', '--yes'], { env: { ...process.env, USERTASKS_URL: APP_URL, USERTASKS_API_KEY: key, XDG_CONFIG_HOME: join(OUT, 'cli-config') }, stdio: 'ignore' })
    app = await findByName(api, '/apps', name)
    log(`installed the Revenue CRM package (${app?.id ?? 'app not found'})`)
  }
  state.crm_app_id = app?.id
  state.crm_app_slug = app?.slug
}

// ─── Main ───

async function main() {
  const health = await fetch(`${MOCK_URL}/health`).catch(() => null)
  if (!health?.ok) throw new Error(`mock services not reachable at ${MOCK_URL}: start node scripts/screenshots/mock-services.mjs first`)

  const key = await ensureTenantAndKey()
  const api = makeApi(key)
  await api('GET', '/me')
  writeState(state)

  const refs = await seedIntegration(api)
  const listVendors = items(await api('GET', `/integrations/${state.integration_id}/references?limit=100`)).find((r) => r.name === 'List vendors')
  state.list_vendors_reference_id = listVendors?.id
  const table = await seedDecisionTable(api)
  const template = await seedEmailTemplate(api)
  await seedActivity(api)
  await seedDataTable(api)
  await seedLogDestinations(api)
  await seedWorkflows(api, { ...refs, table, template })
  // Vendor onboarding keeps its runs: they must stay on v1 for the migration shots.
  if (process.argv.includes('--reset-runs')) await resetRuns([state.workflow_id, state.purchase_workflow_id])
  await seedPeople(api)
  await seedPurchaseWorkflow(api, { getVendor: refs.getVendor, table, template })
  await seedDocumentWorkflows(api, { template })
  await seedMediaWorkflows(api, { template })
  writeState(state)

  await seedRuns(api)
  await seedOnboardingRuns(api)
  await seedOnboardingV2(api)
  await seedPurchaseRun(api)
  await seedReport(api)
  await seedSalesReport(api)
  await seedColleagues(api)
  writeState(state)
  await seedAgentSettings()
  await seedExpenseForm(api)
  await seedConnectors(api)
  await seedSharing(api)
  await seedObject(api)
  await seedCapexWorkflow(api)
  await seedTeamTasks(api)
  await seedTrainingPackage(api, key)
  await seedCrmPackage(api, key)
  writeState(state)
  if (CRON_SECRET) await ship(3)

  const runs = items(await api('GET', `/workflows/runs?workflow_id=${state.workflow_id}&limit=100`))
  state.runs = runs.map((r) => ({ id: r.id, status: r.status, title: r.title }))
  state.failed_run_id = runs.find((r) => r.status === 'failed')?.id
  state.completed_run_id = runs.find((r) => r.status === 'completed')?.id
  state.auto_approved_run_id = runs.find((r) => r.status === 'completed' && /INV-24017/.test(r.title ?? ''))?.id
  state.approved_run_id = runs.find((r) => r.status === 'completed' && /INV-24018/.test(r.title ?? ''))?.id
  const openTasks = items(await api('GET', '/tasks?is_workflow_task=true&limit=100')).filter((t) => t.status !== 'completed')
  state.task_id = openTasks.find((t) => /INV-24020/.test(t.title))?.id ?? openTasks[0]?.id
  writeState(state)
  console.log('\nRuns:')
  for (const r of state.runs) console.log(`  ${r.status.padEnd(10)} ${r.title ?? ''} ${r.id}`)
  console.log(`\nDemo state → ${join(OUT, 'demo-state.json')}`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
