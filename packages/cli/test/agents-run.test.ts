import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { coerceParam, parseParamFiles } from '../src/commands/agent-run'
import { harness, ok, type Recorded } from './helpers'

const env = { USERTASKS_URL: 'https://tasks.test', USERTASKS_API_KEY: 'ut_key' }

const agent = {
  id: 'ag1', name: 'Invoice reviewer',
  output_config: {
    variables: [],
    parameters: [
      { name: 'customer', type: 'string', required: true, description: 'Who the invoice is for' },
      { name: 'amount', type: 'number' },
      { name: 'urgent', type: 'boolean' },
      { name: 'currency', type: 'choice', options: ['USD', 'EUR'], default: 'USD' },
      { name: 'lines', type: 'collection' },
      { name: 'invoice', type: 'file' },
      { name: 'notes', type: 'text' },
    ],
  },
}

function responder(result: unknown = { status: 'completed', run_id: 'run-1', response: 'Looks fine.', outputs: { approve: true } }) {
  return (req: Recorded) => req.method === 'GET' ? ok({ agent }) : ok(result)
}
const executeBody = (requests: Recorded[]) => requests.find((r) => r.method === 'POST')?.body as Record<string, any> | undefined

describe('agents start', () => {
  it('converts --param values by declared type and runs the agent', async () => {
    const h = harness({ env, responder: responder() })
    const code = await h.run('agents', 'start', 'ag1', '-m', 'Review it', '--param', 'customer=Acme', '--param', 'amount=1250.50', '--param', 'urgent=yes', '--param', 'lines=[{"sku":"A1","qty":2}]', '-o', 'table')
    expect(code).toBe(0)
    expect(h.requests.map((r) => `${r.method} ${r.url.pathname}`)).toEqual(['GET /api/v1/agents/ag1', 'POST /api/v1/agents/ag1/execute'])
    expect(executeBody(h.requests)).toEqual({ message: 'Review it', parameters: { customer: 'Acme', amount: 1250.5, urgent: true, lines: [{ sku: 'A1', qty: 2 }] } })
    expect(h.stdout()).toContain('Looks fine.')
  })

  it('--param-file sends a file parameter inline and other parameters as text; -f merges (flags win)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ut-agent-'))
    writeFileSync(join(dir, 'invoice.pdf'), 'PDFDATA')
    writeFileSync(join(dir, 'notes.txt'), 'Paid by wire.')
    writeFileSync(join(dir, 'params.json'), JSON.stringify({ parameters: { customer: 'From file', amount: 1 } }))
    const h = harness({ env, responder: responder({ job_id: 'job-7' }) })
    const code = await h.run('agents', 'start', 'ag1', '-f', join(dir, 'params.json'), '--param', 'amount=2', '--param-file', `invoice=@${join(dir, 'invoice.pdf')}`, '--param-file', `notes=@${join(dir, 'notes.txt')}`, '--async', '-o', 'table')
    expect(code).toBe(0)
    const body = executeBody(h.requests)!
    expect(body.message).toBe('Run with these parameters.')
    expect(body.async).toBe(true)
    expect(body.parameters).toEqual({
      customer: 'From file', amount: 2, notes: 'Paid by wire.',
      invoice: { name: 'invoice.pdf', mime_type: 'application/pdf', content_base64: Buffer.from('PDFDATA').toString('base64') },
    })
    expect(h.stdout()).toContain('job job-7')
  })

  it('refuses unknown parameters and missing required ones before running anything', async () => {
    const h = harness({ env, responder: responder() })
    expect(await h.run('agents', 'start', 'ag1', '--param', 'customer=Acme', '--param', 'colour=red')).toBe(2)
    expect(h.stderr()).toMatch(/no parameter "colour" \(it takes customer, amount/)
    const h2 = harness({ env, responder: responder() })
    expect(await h2.run('agents', 'start', 'ag1', '--param', 'amount=3')).toBe(2)
    expect(h2.stderr()).toMatch(/missing required parameter for "Invoice reviewer"/)
    expect(h2.requests.filter((r) => r.method === 'POST')).toHaveLength(0)
  })

  it('type errors are usage errors', () => {
    expect(() => coerceParam({ name: 'amount', type: 'number' }, 'lots')).toThrow(/not a number/)
    expect(() => coerceParam({ name: 'currency', type: 'choice', options: ['USD'] }, 'GBP')).toThrow(/not one of USD/)
    expect(() => coerceParam({ name: 'lines', type: 'collection' }, '{oops')).toThrow(/not valid JSON/)
    expect(coerceParam({ name: 'docs', type: 'files' }, 'a, b')).toEqual(['a', 'b'])
    expect(() => parseParamFiles(['invoice=@big.bin'], [{ name: 'invoice', type: 'file' }], () => new Uint8Array(11 * 1024 * 1024))).toThrow(/larger than 10 MB/)
    expect(parseParamFiles(['docs=@a.png', 'docs=@b.png'], [{ name: 'docs', type: 'files' }], () => new Uint8Array([1])).docs).toHaveLength(2)
  })
})
