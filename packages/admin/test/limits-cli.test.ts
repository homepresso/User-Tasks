import { describe, expect, it } from 'vitest'
import { parseCommand, USAGE, UsageError } from '../src/cli'
import { runLimitsCommand } from '../src/limits-cli'
import type { SqlClient } from '@/lib/admin/ops/instance-db'

/**
 * usertasks-admin limits: argument parsing and the commands over a fake SQL
 * client (instance_settings / tenant_limit_overrides / instance_admin_audit).
 * The real-database round trip is in __tests__/instance-limits-db.test.ts.
 */

function fakeDb(settings: Record<string, unknown> = {}): SqlClient & { queries: Array<{ text: string; values?: unknown[] }> } {
  const queries: Array<{ text: string; values?: unknown[] }> = []
  return {
    queries,
    async query(text: string, values?: unknown[]) {
      queries.push({ text, values })
      if (/to_regclass/.test(text)) return { rows: [{ ok: true }] } as never
      if (/FROM public\.instance_settings/.test(text)) return { rows: Object.entries(settings).map(([key, value]) => ({ key, value, secret: false })) } as never
      return { rows: [], rowCount: 1 } as never
    },
  }
}

function io(env: NodeJS.ProcessEnv = {}) {
  const lines: string[] = []
  const errors: string[] = []
  return { lines, errors, env, out: (l: string) => lines.push(l), err: (l: string) => errors.push(l) }
}

describe('usertasks-admin limits', () => {
  it('parses list / get / set / reset and refuses bad arguments', () => {
    expect(parseCommand(['limits']).command).toEqual({ kind: 'limits', action: 'list', args: [] })
    expect(parseCommand(['limits', 'set', 'imports.max_rows', '60000', '--reason', 'big files']).values.reason).toBe('big files')
    expect(parseCommand(['limits', 'get', 'imports.max_rows', '--tenant', 'x']).command).toMatchObject({ action: 'get', args: ['imports.max_rows'] })
    for (const argv of [['limits', 'set', 'imports.max_rows'], ['limits', 'get'], ['limits', 'frob'], ['limits', 'list', 'extra']]) {
      expect(() => parseCommand(argv), argv.join(' ')).toThrow(UsageError)
    }
    expect(USAGE).toMatch(/usertasks-admin limits set <key> <value>/)
  })

  it('lists effective values with their source (this shell\'s environment applies)', async () => {
    const out = io({ FORM_ATTACHMENT_MAX_MB: '10' })
    expect(await runLimitsCommand('list', [], fakeDb({ 'limits.imports.max_rows': 70000 }), { actor: 'ops', json: true }, out)).toBe(0)
    const rows = JSON.parse(out.lines.join('\n')) as Array<{ key: string; value: number; source: string }>
    expect(rows.find((r) => r.key === 'imports.max_rows')).toMatchObject({ value: 70000, source: 'instance' })
    expect(rows.find((r) => r.key === 'uploads.form_attachment_max_mb')).toMatchObject({ value: 10, source: 'env' })
    expect(rows.find((r) => r.key === 'imports.max_columns')).toMatchObject({ value: 200, source: 'default' })
  })

  it('sets a value (validated), writes the audit row and refuses fixed / pinned / out-of-range values', async () => {
    const db = fakeDb()
    const out = io()
    expect(await runLimitsCommand('set', ['imports.max_rows', '60000'], db, { actor: 'ops' }, out)).toBe(0)
    expect(db.queries.some((q) => /INSERT INTO public\.instance_settings/.test(q.text) && q.values?.[0] === 'limits.imports.max_rows' && q.values?.[1] === '60000')).toBe(true)
    const audit = db.queries.find((q) => /INSERT INTO public\.instance_admin_audit/.test(q.text))!
    expect(audit.values).toEqual(expect.arrayContaining(['cli:ops', 'limits.set', 'imports.max_rows', 'ok', 'cli']))
    expect(await runLimitsCommand('set', ['imports.max_rows', '9000000'], fakeDb(), { actor: 'ops' }, io())).toBe(2)
    expect(await runLimitsCommand('set', ['platform.storage_file_mb', '60'], fakeDb(), { actor: 'ops' }, io())).toBe(2)
    const pinned = io({ LIMITS_PINNED: 'imports.max_rows' })
    expect(await runLimitsCommand('set', ['imports.max_rows', '60000'], fakeDb(), { actor: 'ops' }, pinned)).toBe(2)
    expect(pinned.errors.join(' ')).toMatch(/pinned by LIMITS_PINNED/)
    expect(await runLimitsCommand('get', ['nope.nothing'], fakeDb(), { actor: 'ops' }, io())).toBe(2)
  })
})
