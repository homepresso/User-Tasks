/**
 * Scripted "model" for the Agent screenshots (assistant-*.webp): an
 * OpenAI-compatible POST /v1/chat/completions that answers each demo prompt
 * with a fixed sequence of tool calls and replies, so the real Agent panel
 * (tools, confirmation cards, build report) renders real results without a
 * model provider. seed-demo.ts points Settings → Agent at it (provider
 * "OpenAI-compatible", base URL http://127.0.0.1:4010/v1).
 *
 * The scenario is picked from the latest person message; the step is the
 * number of model turns since that message (a tool call, its result, the next
 * call…). Ids come from scripts/screenshots/.out/demo-state.json.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const STATE = join(process.env.DEMO_OUT_DIR ?? join(dirname(fileURLToPath(import.meta.url)), '.out'), 'demo-state.json')
const state = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, 'utf8')) : {})

let seq = 0
const call = (name, args) => ({ id: `call_demo_${++seq}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })

/** Each scenario: [match, steps]; a step is { content?, tool_calls? } (no tool_calls = the final answer). */
const SCENARIOS = [
  [/fill in this expense claim/i, () => [
    {
      tool_calls: [call('propose_field_values', {
        values: [
          { key: 'full_name', value: 'Ada Brooks', reason: 'Your profile' },
          { key: 'email', value: 'ada@northwind.example', reason: 'Your profile' },
          { key: 'expense_date', value: '2026-11-05', reason: 'The date you mentioned' },
          { key: 'category', value: 'Travel', reason: 'Best match for a taxi fare' },
          { key: 'amount', value: '64.20', reason: 'The amount you mentioned' },
          { key: 'description', value: 'Taxi from Seattle-Tacoma airport to the client meeting at Contoso.', reason: 'From your description' },
          { key: 'cost_centre', value: 'CC-200 Sales', reason: 'Client meetings are charged to Sales' },
        ],
      })],
    },
    { content: "I've suggested values for the fields I could fill from what you told me. Review them in the card and press **Apply all** — I won't submit the form; that's your click when you're ready." },
  ]],
  [/summari[sz]e this request/i, () => [
    { tool_calls: [call('get_task_history', {})] },
    {
      content: '**Summary:** Tailspin Consulting invoiced USD 12,600 (INV-24020) for consulting hours. The vendor is rated medium risk, and the approval policy rule "Mid-size invoice" needs a finance manager\'s approval. Nina Patel submitted it; there are no comments yet.',
      tool_calls: [call('suggest_outcome', { outcome: 'Approved', reason: 'The invoice matches a known vendor and the approval policy, and nothing in the activity raises a concern.' })],
    },
    { tool_calls: [call('draft_comment', { kind: 'outcome_note', text: 'Approved: matches the Tailspin consulting engagement and is within the finance manager limit.' })] },
    { content: "I've drafted a note you can copy or post. The decision is yours — choose the outcome with the task's buttons." },
  ]],
  [/work phone/i, () => {
    const s = state()
    const fields = [...(s.expense_form_fields ?? []), { key: 'work_phone', label: 'Work phone', type: 'phone', required: true, placeholder: '+1 206 555 0100', help_text: 'Include the country code' }]
    return [
      { tool_calls: [call('forms_get', { form_id: s.expense_form_id, version: 'draft' })] },
      { content: "I'll add a required **Work phone** field that checks the number's format.", tool_calls: [call('forms_update', { form_id: s.expense_form_id, fields })] },
      { content: 'Done: **Work phone** is on the draft. Publish the form when you are ready for people to see it.' },
    ]
  }],
  [/build this process/i, () => {
    const hr = state().user_id
    return [
      {
        content: 'From your process I plan a table, two forms and the workflow:',
        tool_calls: [call('build_plan', {
          title: 'Leave requests',
          items: [
            {
              key: 'records', kind: 'data_table', role: 'main', name: 'Leave records', summary: 'Employee, start, end, days, reason, status',
              args: {
                name: 'Leave records', description: 'Approved and declined leave requests',
                columns: [
                  { key: 'employee', name: 'Employee', type: 'text', required: true },
                  { key: 'start_date', name: 'Start date', type: 'date', required: true },
                  { key: 'end_date', name: 'End date', type: 'date', required: true },
                  { key: 'reason', name: 'Reason', type: 'text' },
                  { key: 'status', name: 'Status', type: 'select', options: ['Approved', 'Declined'] },
                ],
              },
            },
            {
              key: 'request', kind: 'form', role: 'start', name: 'Leave request', summary: 'Employee, start, end, reason',
              args: {
                name: 'Leave request', description: 'Ask for time off',
                fields: [
                  { key: 'employee', label: 'Employee', type: 'text', required: true },
                  { key: 'start_date', label: 'Start date', type: 'date', required: true },
                  { key: 'end_date', label: 'End date', type: 'date', required: true },
                  { key: 'reason', label: 'Reason', type: 'textarea' },
                ],
              },
            },
            {
              key: 'approval', kind: 'form', role: 'task', name: 'Leave approval', summary: 'The request (read only) and a comment',
              args: {
                name: 'Leave approval', description: 'Manager review of a leave request',
                fields: [
                  { key: 'employee', label: 'Employee', type: 'text', read_only: true },
                  { key: 'start_date', label: 'Start date', type: 'date', read_only: true },
                  { key: 'end_date', label: 'End date', type: 'date', read_only: true },
                  { key: 'comment', label: 'Comment', type: 'textarea' },
                ],
              },
            },
            {
              key: 'flow', kind: 'workflow', role: 'process', name: 'Leave request', summary: 'Submit → manager approves or declines → HR records the leave',
              depends_on: ['records', 'request', 'approval'],
              args: {
                name: 'Leave request', description: 'An employee requests leave; their manager approves or declines it; HR records it.',
                trigger_type: 'form_submitted', trigger_config: JSON.stringify({ form_id: '{{ref:request.id}}' }),
                // workflows_create takes nodes, edges and trigger_config as JSON strings.
                nodes: JSON.stringify([
                  { id: 'trigger', type: 'form_submitted', label: 'Leave requested', position: { x: 400, y: 20 }, config: { form_id: '{{ref:request.id}}' } },
                  {
                    id: 'approve', type: 'user_task', label: 'Manager approval', position: { x: 400, y: 180 },
                    config: {
                      task_title: 'Leave request: {{form.employee}}', form_id: '{{ref:approval.id}}', outcomes: ['Approved', 'Declined'],
                      assignees: [{ type: 'initiator_manager' }, { type: 'user', id: hr }], assignees_mode: 'claim',
                      field_values: { employee: '{{form.employee}}', start_date: '{{form.start_date}}', end_date: '{{form.end_date}}' },
                    },
                  },
                  {
                    id: 'record', type: 'update_data_table', label: 'Record the leave', position: { x: 250, y: 360 },
                    config: { table_id: '{{ref:records.id}}', operation: 'insert', values: { employee: '{{form.employee}}', start_date: '{{form.start_date}}', end_date: '{{form.end_date}}', reason: '{{form.reason}}', status: 'Approved' } },
                  },
                  { id: 'declined', type: 'log', label: 'Leave declined', position: { x: 550, y: 360 }, config: { message: 'Leave for {{form.employee}} declined', level: 'info' } },
                ]),
                edges: JSON.stringify([
                  { id: 'e1', source: 'trigger', target: 'approve' },
                  { id: 'e2', source: 'approve', target: 'record', label: 'Approved' },
                  { id: 'e3', source: 'approve', target: 'declined', label: 'Declined' },
                ]),
              },
            },
          ],
        })],
      },
      { content: 'Built the leave request process: the **Leave records** table, the **Leave request** and **Leave approval** forms and the **Leave request** workflow (an inactive draft). Open the workflow to test it, then publish it and turn it on.' },
    ]
  }],
]

function lastUserIndex(messages) {
  for (let i = messages.length - 1; i >= 0; i--) if (messages[i]?.role === 'user') return i
  return -1
}

function textOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map((p) => (p?.type === 'text' ? p.text : '')).join(' ')
  return ''
}

/** The answer to one chat completion request (OpenAI wire format, not streamed). */
export function agentReply(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : []
  const at = lastUserIndex(messages)
  const prompt = at >= 0 ? textOf(messages[at].content) : ''
  const step = messages.slice(at + 1).filter((m) => m?.role === 'assistant').length
  const scenario = SCENARIOS.find(([re]) => re.test(prompt))
  const steps = scenario ? scenario[1]() : [{ content: 'This demo model only answers the scripted screenshot prompts.' }]
  const reply = steps[Math.min(step, steps.length - 1)]
  // MOCK_AGENT_DEBUG=1: print the tool results the Agent sent back (to fix a scripted call the app refuses).
  if (process.env.MOCK_AGENT_DEBUG) for (const m of messages.slice(at + 1)) if (m?.role === 'tool') console.log(`[agent] ${m.name ?? 'tool'} → ${textOf(m.content).slice(0, 1500)}`)
  const message = { role: 'assistant', content: reply.content ?? (reply.tool_calls ? null : ''), ...(reply.tool_calls ? { tool_calls: reply.tool_calls } : {}) }
  return {
    id: `chatcmpl-demo-${Date.now()}`, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body?.model ?? 'northwind-demo',
    choices: [{ index: 0, message, finish_reason: reply.tool_calls ? 'tool_calls' : 'stop' }],
    usage: { prompt_tokens: 1200, completion_tokens: 180, total_tokens: 1380 },
  }
}
