/**
 * Task rules on the server without a database (lib/tasks/task-rules-runtime.ts):
 * the tally function's JSON (new and old tasks), stage placement and weights,
 * the response checks (changes off, separation of duties, people not taking
 * part), the schema-missing detection (old completion rules keep working
 * before 20270203140000), and export / import of rule qualifiers.
 */
import { describe, expect, it } from 'vitest'
import {
  isMissingRulesSchema, parseTally, ruleResponseCheck, stageFor, tallyFromVoters, TaskRuleRefusedError, weightFor,
} from '@/lib/tasks/task-rules-runtime'
import { normaliseTaskRules } from '@/lib/tasks/task-rules'

const RULES = normaliseTaskRules({
  groups: [
    { id: 'mgr', label: 'Managers', any_of: [{ type: 'people_manager' }] },
    { id: 'dir', label: 'Directors', any_of: [{ type: 'job_title', value: 'Director' }], weight: 2 },
  ],
  decisions: [{ outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1 } }],
  stages: [
    { label: 'L1', groups: ['mgr'], pass: { type: 'threshold', outcome: 'Approved', count: 1 } },
    { label: 'L2', groups: ['dir'], pass: { type: 'threshold', outcome: 'Approved', count: 1 } },
  ],
  stages_outcome: 'Approved',
})!

describe('tally JSON', () => {
  it('reads voter buckets and uncounted responses', () => {
    const t = parseTally({ legacy: false, buckets: [{ g: ['dir'], s: 1, o: 'Approved', a: true, x: false, n: 3, w: 6 }, { g: [], s: 0, o: null, a: false, x: false, n: 2, w: 2 }], outside: { Rejected: 1 } })
    expect(t).toEqual({
      buckets: [
        { groups: ['dir'], stage: 1, outcome: 'Approved', active: true, excluded: false, count: 3, weight: 6 },
        { groups: [], stage: 0, outcome: null, active: false, excluded: false, count: 2, weight: 2 },
      ],
      uncounted: { Rejected: 1 },
    })
  })
  it('old tasks: responses by outcome plus the people still to respond (base − responses)', () => {
    const t = parseTally({ legacy: true, responses: { Approved: 2, Rejected: 1 }, base: 5 })!
    expect(t.legacy).toBe(true)
    expect(t.buckets.map((b) => [b.outcome, b.count])).toEqual([['Approved', 2], ['Rejected', 1], [null, 2]])
  })
})

describe('placement and weights', () => {
  it('a person takes part in the first stage whose groups they match; none → not placed', () => {
    expect(stageFor(RULES, new Set(['mgr', 'dir']))).toBe(0)
    expect(stageFor(RULES, new Set(['dir']))).toBe(1)
    expect(stageFor(RULES, new Set())).toBe(-1)
  })
  it('weight: the highest of their groups (default 1)', () => {
    expect(weightFor(RULES, new Set(['mgr', 'dir']))).toBe(2)
    expect(weightFor(RULES, new Set(['mgr']))).toBe(1)
  })
  it('a voter plan becomes buckets by (groups, stage, excluded)', () => {
    const t = tallyFromVoters([
      { groups: ['dir'], stage: 1, weight: 2, excluded: false },
      { groups: ['dir'], stage: 1, weight: 2, excluded: false },
      { groups: [], stage: 0, weight: 1, excluded: true },
    ])
    expect(t.buckets).toEqual([
      { groups: ['dir'], stage: 1, outcome: null, active: true, excluded: false, count: 2, weight: 4 },
      { groups: [], stage: 0, outcome: null, active: true, excluded: true, count: 1, weight: 1 },
    ])
  })
})

describe('response checks', () => {
  const db = (voter: unknown, previous: unknown, voterError: unknown = null) => ({
    from: (table: string) => {
      const b: any = { select: () => b, eq: () => b, maybeSingle: async () => (table === 'task_rule_voters' ? { data: voter, error: voterError } : { data: previous, error: null }) }
      return b
    },
  }) as any
  const task = (options: Record<string, unknown>) => ({ id: 't', metadata: { task_rules: { groups: [], decisions: [{ outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 1 } }], options } } })

  it('changes off: a second response is refused', async () => {
    await expect(ruleResponseCheck(db({ excluded: false }, { outcome: 'Approved' }), task({ allow_change: false }), 'u')).rejects.toBeInstanceOf(TaskRuleRefusedError)
  })
  it('changes allowed: the earlier response is reported (timeline: previous outcome)', async () => {
    expect(await ruleResponseCheck(db({ excluded: false }, { outcome: 'Approved' }), task({}), 'u')).toEqual({ previousOutcome: 'Approved', counts: true, note: null })
  })
  it('separation of duties: blocked refuses, not_counted records without counting', async () => {
    await expect(ruleResponseCheck(db({ excluded: true }, null), task({ self_approval: 'blocked' }), 'u')).rejects.toThrow(/separation of duties/)
    expect((await ruleResponseCheck(db({ excluded: true }, null), task({ self_approval: 'not_counted' }), 'u')).counts).toBe(false)
  })
  it('someone not taking part: recorded, not counted; before the migration everyone counts', async () => {
    expect((await ruleResponseCheck(db(null, null), task({}), 'u')).counts).toBe(false)
    expect((await ruleResponseCheck(db(null, null, { code: '42P01' }), task({}), 'u')).counts).toBe(true)
  })
})

describe('migration not applied', () => {
  it('recognises missing tables / functions', () => {
    expect(isMissingRulesSchema({ code: '42883', message: 'function public.task_rule_tally(uuid) does not exist' })).toBe(true)
    expect(isMissingRulesSchema({ code: 'PGRST202', message: 'Could not find the function' })).toBe(true)
    expect(isMissingRulesSchema({ message: 'relation "public.task_rule_voters" does not exist' })).toBe(true)
    expect(isMissingRulesSchema({ code: '23505', message: 'duplicate key' })).toBe(false)
  })
})

describe('export / import of rule qualifiers (lib/portability)', () => {
  it('people and teams in rule groups and escalation are requirements; roles are dependencies and remap', async () => {
    const { scanAssetReferences } = await import('@/lib/portability/dependencies')
    const { remapKnownIds } = await import('@/lib/portability/id-maps')
    const USER = '00000000-0000-4000-8000-0000000000a1'
    const TEAM = '00000000-0000-4000-8000-0000000000a2'
    const ROLE = '00000000-0000-4000-8000-0000000000a3'
    const ROLE2 = '00000000-0000-4000-8000-0000000000a4'
    const workflow = { id: 'w', nodes: [{ id: 'n', type: 'user_task', config: { task_rules: {
      groups: [{ id: 'g', label: 'G', any_of: [{ type: 'user', id: USER }, { type: 'team', id: TEAM }, { type: 'role', id: ROLE }, { type: 'job_title', value: 'Director' }] }],
      decisions: [], options: { deadline: { action: 'escalate', escalate_to: [{ type: 'role', id: ROLE }] } },
    } } }] }
    const scanned = scanAssetReferences(workflow)
    expect(scanned.people).toEqual([
      { kind: 'user', id: USER, path: ['nodes', 0, 'config', 'task_rules', 'groups', 0, 'any_of', 0, 'id'] },
      { kind: 'team', id: TEAM, path: ['nodes', 0, 'config', 'task_rules', 'groups', 0, 'any_of', 1, 'id'] },
    ])
    expect(scanned.refs).toContainEqual({ type: 'role', id: ROLE, path: ['nodes', 0, 'config', 'task_rules', 'groups', 0, 'any_of', 2, 'id'] })
    expect(scanned.refs).toContainEqual({ type: 'role', id: ROLE, path: ['nodes', 0, 'config', 'task_rules', 'options', 'deadline', 'escalate_to', 0, 'id'] })
    const maps: any = new Proxy({}, { get: (_t, key) => (key === 'role' ? { [ROLE]: ROLE2 } : {}) })
    const remapped = remapKnownIds(workflow, maps) as any
    expect(remapped.nodes[0].config.task_rules.groups[0].any_of[2]).toEqual({ type: 'role', id: ROLE2 })
    expect(remapped.nodes[0].config.task_rules.options.deadline.escalate_to[0]).toEqual({ type: 'role', id: ROLE2 })
  })
})

describe('the tally function failing', () => {
  /** A client whose task_rule_tally always errors (not a missing schema) and whose tables answer the old paged read. */
  const failingDb = () => ({
    rpc: async () => ({ data: null, error: { code: '57014', message: 'canceling statement due to statement timeout' } }),
    from: (table: string) => {
      let head = false
      const b: any = {
        select: (_c?: string, o?: { head?: boolean }) => { if (o?.head) head = true; return b },
        eq: () => b, gt: () => b, order: () => b, limit: () => b, in: () => b,
        maybeSingle: async () => ({ data: null, error: null }),
        then: (resolve: (v: any) => void) => {
          if (table === 'task_responses') return resolve({ data: [{ user_id: 'u1', outcome: 'Approved' }], error: null })
          if (head) return resolve({ count: table === 'task_assignees' ? 2 : 0, error: null })
          return resolve({ data: [], error: null })
        },
      }
      return b
    },
  }) as any

  it('a task WITHOUT task_rules falls back to the old paged read (it can always complete)', async () => {
    const { loadTaskRuleContext } = await import('@/lib/tasks/task-rules-runtime')
    const ctx = await loadTaskRuleContext(failingDb(), { id: 't', tenant_id: 'x', metadata: { completion_rule: 'all_complete' } })
    expect(ctx.explicit).toBe(false)
    expect(ctx.tally.legacy).toBe(true)
    expect(ctx.tally.buckets.map((b) => [b.outcome, b.count])).toEqual([['Approved', 1], [null, 1]])
  })

  it('a task WITH task_rules fails closed (no decision on a guess)', async () => {
    const { loadTaskRuleContext } = await import('@/lib/tasks/task-rules-runtime')
    const task = { id: 't', tenant_id: 'x', metadata: { task_rules: { groups: [], decisions: [{ outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 1 } }] } } }
    await expect(loadTaskRuleContext(failingDb(), task)).rejects.toThrow(/Could not count the task's responses/)
  })
})
