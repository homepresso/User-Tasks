/**
 * Task rules evaluator (lib/tasks/task-rules.ts), table-driven: every
 * threshold kind, qualified groups, AND / OR, vetoes, stages, weights and
 * each edge case (early decision, impossible rules, ties, abstentions,
 * people who left, overlapping groups, separation of duties, deadlines on
 * the responses so far, people added later), the plain-words progress, the
 * validation, the presets — and that old completion rules give the same
 * results through the new model.
 */
import { describe, expect, it } from 'vitest'
import {
  DEFAULT_RULE_OPTIONS, describeTaskRules, effectiveTaskRules, evaluateTaskRules, legacyTaskRules, maxFlowMeets,
  normaliseTaskRules, presetTaskRules, taskRulesProblems, tallyFromResponses,
  type RuleTallyBucket, type TaskRuleOptions, type TaskRules,
} from '@/lib/tasks/task-rules'

const OUTCOMES = ['Approved', 'Rejected', 'No opinion']

/** A bucket: people with these groups who chose `outcome` (null: not yet). */
const b = (groups: string[], outcome: string | null, count = 1, extra: Partial<RuleTallyBucket> = {}): RuleTallyBucket =>
  ({ groups, stage: 0, outcome, active: true, excluded: false, count, weight: count, ...extra })

const rules = (partial: Partial<TaskRules> & { options?: Partial<TaskRuleOptions> }): TaskRules =>
  normaliseTaskRules({ groups: [], decisions: [], ...partial, options: { ...DEFAULT_RULE_OPTIONS, ...partial.options } })!

const GROUPS = [
  { id: 'directors', label: 'Directors', any_of: [{ type: 'role', id: 'director' }, { type: 'role', id: 'vp' }] },
  { id: 'finance', label: 'Finance', any_of: [{ type: 'team', id: 'fin' }] },
  { id: 'legal', label: 'Legal', any_of: [{ type: 'team', id: 'legal' }] },
  { id: 'cfo', label: 'CFO', any_of: [{ type: 'job_title', value: 'Chief Financial Officer' }], weight: 3 },
]

interface Case {
  name: string
  rules: TaskRules
  buckets: RuleTallyBucket[]
  latest?: string
  stage?: number
  bestEffort?: boolean
  uncounted?: Record<string, number>
  expect: { status: string; outcome?: string; kind?: string; advance?: number; waiting?: string[] }
}

const approveN = (n: number, extra: Partial<TaskRules> = {}) => rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: n } }], ...extra } as any)

const CASES: Case[] = [
  // ── Thresholds ──
  { name: 'count: 2 of the needed 3 approved → waiting', rules: approveN(3), buckets: [b([], 'Approved', 2), b([], null, 3)], expect: { status: 'waiting', waiting: ['everyone'] } },
  { name: 'count: 3 approved → Approved', rules: approveN(3), buckets: [b([], 'Approved', 3), b([], null, 2)], expect: { status: 'decided', outcome: 'Approved', kind: 'decision' } },
  {
    name: 'per outcome: Approve needs 5, Reject needs 2 — 2 rejects decide Rejected',
    rules: rules({ decisions: [
      { id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 5 } },
      { id: 'r', outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 2 } },
    ] } as any),
    buckets: [b([], 'Approved', 4), b([], 'Rejected', 2), b([], null, 4)],
    expect: { status: 'decided', outcome: 'Rejected' },
  },
  { name: 'percentage: 60% of 10 eligible needs 6 — 5 waits', rules: rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', percent: 60 } }] } as any), buckets: [b([], 'Approved', 5), b([], null, 5)], expect: { status: 'waiting' } },
  { name: 'percentage: 60% of 10 eligible — 6 decides', rules: rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', percent: 60 } }] } as any), buckets: [b([], 'Approved', 6), b([], null, 4)], expect: { status: 'decided', outcome: 'Approved' } },
  { name: 'majority of 4 eligible needs 3 (2 is not a majority)', rules: rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'majority' } }] } as any), buckets: [b([], 'Approved', 2), b([], null, 2)], expect: { status: 'waiting' } },
  { name: 'majority of 4 eligible: 3 decides', rules: rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'majority' } }] } as any), buckets: [b([], 'Approved', 3), b([], null, 1)], expect: { status: 'decided', outcome: 'Approved' } },
  { name: 'two thirds of 9 needs 6 — 5 waits', rules: rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'two_thirds' } }] } as any), buckets: [b([], 'Approved', 5), b([], null, 4)], expect: { status: 'waiting' } },
  { name: 'two thirds of 9: 6 decides', rules: rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'two_thirds' } }] } as any), buckets: [b([], 'Approved', 6), b([], null, 3)], expect: { status: 'decided', outcome: 'Approved' } },
  { name: 'three quarters of 8 needs 6', rules: rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'three_quarters' } }] } as any), buckets: [b([], 'Approved', 6), b([], null, 2)], expect: { status: 'decided', outcome: 'Approved' } },
  {
    name: 'unanimous: one reject makes "all approve" impossible → the fallback decides early',
    rules: rules({ decisions: [{ id: 'all', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'all' } }], options: { on_impossible: { action: 'outcome', outcome: 'Rejected', at_start: 'warn' } } } as any),
    buckets: [b([], 'Approved', 3), b([], 'Rejected', 1), b([], null, 6)],
    expect: { status: 'decided', outcome: 'Rejected', kind: 'impossible' },
  },
  {
    name: 'consensus (same outcome, anyone): disagreement with changes allowed stays open (impossible, wait)',
    rules: presetTaskRules('consensus', { outcomes: OUTCOMES }),
    buckets: [b([], 'Approved', 2), b([], 'Rejected', 1)],
    expect: { status: 'impossible' },
  },
  { name: 'consensus: everyone chose the same outcome', rules: presetTaskRules('consensus', { outcomes: OUTCOMES }), buckets: [b([], 'Rejected', 3)], expect: { status: 'decided', outcome: 'Rejected' } },
  {
    name: 'votes cast: a majority of the votes with a quorum of 3 — 2 of 2 waits for the quorum',
    rules: rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'majority', of: 'votes', quorum: 3 } }] } as any),
    buckets: [b([], 'Approved', 2), b([], null, 8)],
    expect: { status: 'waiting' },
  },
  {
    name: 'votes cast: 2 of 3 votes cast (quorum 3) is a majority',
    rules: rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'majority', of: 'votes', quorum: 3 } }] } as any),
    buckets: [b([], 'Approved', 2), b([], 'Rejected', 1), b([], null, 7)],
    expect: { status: 'decided', outcome: 'Approved' },
  },

  // ── Qualified approvers ──
  {
    name: '"2 directors or VPs": approvals from others do not count',
    rules: rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2, group: 'directors' } }] } as any),
    buckets: [b([], 'Approved', 5), b(['directors'], 'Approved', 1), b(['directors'], null, 2)],
    expect: { status: 'waiting', waiting: ['Directors'] },
  },
  {
    name: '"2 directors or VPs": the second director decides',
    rules: rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2, group: 'directors' } }] } as any),
    buckets: [b([], 'Approved', 5), b(['directors'], 'Approved', 2), b(['directors'], null, 1)],
    expect: { status: 'decided', outcome: 'Approved' },
  },
  {
    name: '"1 from Finance and 1 from Legal": Finance alone waits on Legal',
    rules: rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'and', all: [{ type: 'threshold', outcome: 'Approved', count: 1, group: 'finance' }, { type: 'threshold', outcome: 'Approved', count: 1, group: 'legal' }] } }] } as any),
    buckets: [b(['finance'], 'Approved', 1), b(['legal'], null, 2)],
    expect: { status: 'waiting', waiting: ['Legal'] },
  },

  // ── Combining ──
  ...((): Case[] => {
    const r = rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'or', any: [
      { type: 'and', all: [{ type: 'threshold', outcome: 'Approved', count: 3 }, { type: 'threshold', outcome: 'Approved', count: 1, group: 'legal' }] },
      { type: 'threshold', outcome: 'Approved', count: 1, group: 'cfo' },
    ] } }] } as any)
    return [
      { name: '(3 approvals AND 1 from Legal) OR the CFO: 3 approvals without Legal wait', rules: r, buckets: [b([], 'Approved', 3), b(['legal'], null, 1), b(['cfo'], null, 1)], expect: { status: 'waiting' } },
      { name: '(3 approvals AND 1 from Legal) OR the CFO: + Legal decides', rules: r, buckets: [b([], 'Approved', 2), b(['legal'], 'Approved', 1), b(['cfo'], null, 1)], expect: { status: 'decided', outcome: 'Approved' } },
      { name: '(3 approvals AND 1 from Legal) OR the CFO: the CFO alone decides', rules: r, buckets: [b([], null, 5), b(['legal'], null, 1), b(['cfo'], 'Approved', 1)], expect: { status: 'decided', outcome: 'Approved' } },
    ]
  })(),

  // ── Veto / blocking ──
  {
    name: 'veto: a Legal reject decides Rejected even when the approvals are there (listed first)',
    rules: rules({ groups: GROUPS, decisions: [
      { id: 'veto', outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1, group: 'legal' } },
      { id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 3 } },
    ] } as any),
    buckets: [b([], 'Approved', 3), b(['legal'], 'Rejected', 1)],
    expect: { status: 'decided', outcome: 'Rejected' },
  },
  { name: 'any reject rejects (preset "All must approve")', rules: presetTaskRules('all', { outcomes: ['Approved', 'Rejected'] }), buckets: [b([], 'Approved', 8), b([], 'Rejected', 1), b([], null, 1)], expect: { status: 'decided', outcome: 'Rejected' } },

  // ── Ordering (stages) ──
  ...((): Case[] => {
    const r = rules({
      groups: [{ id: 'mgr', label: 'Managers', any_of: [{ type: 'people_manager' }] }, GROUPS[0]],
      decisions: [{ id: 'veto', outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1 } }],
      stages: [
        { id: 'l1', label: 'Level 1', groups: ['mgr'], pass: { type: 'threshold', outcome: 'Approved', count: 1 } },
        { id: 'l2', label: 'Level 2', groups: ['directors'], pass: { type: 'threshold', outcome: 'Approved', count: 2 } },
      ],
      stages_outcome: 'Approved',
    } as any)
    const later = (outcome: string | null, count = 1) => b(['directors'], outcome, count, { stage: 1 })
    return [
      { name: 'stages: level 1 approves → level 2 opens', rules: r, buckets: [b(['mgr'], 'Approved', 1), later(null, 3)], stage: 0, expect: { status: 'advance', advance: 1, waiting: ['Level 2'] } },
      { name: 'stages: level 2 votes do not pass level 1', rules: r, buckets: [b(['mgr'], null, 1), later('Approved', 2), later(null, 1)], stage: 0, expect: { status: 'waiting', waiting: ['Level 1'] } },
      { name: 'stages: the last stage passing decides the stages outcome', rules: r, buckets: [b(['mgr'], 'Approved', 1), later('Approved', 2), later(null, 1)], stage: 1, expect: { status: 'decided', outcome: 'Approved', kind: 'stage' } },
      { name: 'stages: a reject at level 2 still vetoes', rules: r, buckets: [b(['mgr'], 'Approved', 1), later('Rejected', 1), later(null, 2)], stage: 1, expect: { status: 'decided', outcome: 'Rejected', kind: 'decision' } },
    ]
  })(),

  // ── Weighted ──
  {
    name: 'weighted: the CFO counts 3 — CFO + 1 reaches a weight of 4',
    rules: rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 4, weighted: true } }] } as any),
    buckets: [b(['cfo'], 'Approved', 1, { weight: 3 }), b([], 'Approved', 1), b([], null, 3)],
    expect: { status: 'decided', outcome: 'Approved' },
  },
  {
    name: 'weighted: 3 ordinary approvals are a weight of 3 (waits)',
    rules: rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 4, weighted: true } }] } as any),
    buckets: [b([], 'Approved', 3), b(['cfo'], null, 1, { weight: 3 })],
    expect: { status: 'waiting' },
  },

  // ── Early decision / impossible ──
  {
    name: 'early: 3 of 4 needed, 2 rejected → can no longer be met → the fallback (Rejected) decides',
    rules: approveN(3, { options: { ...DEFAULT_RULE_OPTIONS, on_impossible: { action: 'outcome', outcome: 'Rejected', at_start: 'warn' } } }),
    buckets: [b([], 'Approved', 1), b([], 'Rejected', 2), b([], null, 1)],
    expect: { status: 'decided', outcome: 'Rejected', kind: 'impossible' },
  },
  { name: 'impossible at assignment: 1 person matches Directors, the rule needs 2', rules: rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2, group: 'directors' } }] } as any), buckets: [b(['directors'], null, 1), b([], null, 9)], expect: { status: 'impossible' } },
  {
    name: 'impossible after a director left (deactivated, not responded)',
    rules: rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2, group: 'directors' } }] } as any),
    buckets: [b(['directors'], 'Approved', 1), b(['directors'], null, 1, { active: false })],
    expect: { status: 'impossible' },
  },
  {
    name: 'people who left: their response keeps counting (keep_votes, default)',
    rules: rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2, group: 'directors' } }] } as any),
    buckets: [b(['directors'], 'Approved', 1, { active: false }), b(['directors'], 'Approved', 1)],
    expect: { status: 'decided', outcome: 'Approved' },
  },
  {
    name: 'people who left: drop_votes removes their response',
    rules: rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2, group: 'directors' } }], options: { departed: 'drop_votes' } } as any),
    buckets: [b(['directors'], 'Approved', 1, { active: false }), b(['directors'], 'Approved', 1), b(['directors'], null, 1)],
    expect: { status: 'waiting' },
  },
  {
    name: 'when_certain: the approvals are there but a Legal veto is still possible → waits',
    rules: rules({ groups: GROUPS, options: { decide: 'when_certain' }, decisions: [
      { id: 'veto', outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1, group: 'legal' } },
      { id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2 } },
    ] } as any),
    buckets: [b([], 'Approved', 2), b(['legal'], null, 1)],
    expect: { status: 'waiting' },
  },
  {
    name: 'when_certain: once Legal approved the veto is impossible → decides',
    rules: rules({ groups: GROUPS, options: { decide: 'when_certain' }, decisions: [
      { id: 'veto', outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1, group: 'legal' } },
      { id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 2 } },
    ] } as any),
    buckets: [b([], 'Approved', 1), b(['legal'], 'Approved', 1), b([], null, 3)],
    expect: { status: 'decided', outcome: 'Approved' },
  },
  { name: 'when_all_responded: met but people are still to respond → waits', rules: approveN(2, { options: { ...DEFAULT_RULE_OPTIONS, decide: 'when_all_responded' } }), buckets: [b([], 'Approved', 2), b([], null, 1)], expect: { status: 'waiting' } },
  { name: 'when_all_responded: everyone responded → decides', rules: approveN(2, { options: { ...DEFAULT_RULE_OPTIONS, decide: 'when_all_responded' } }), buckets: [b([], 'Approved', 2), b([], 'Rejected', 1)], expect: { status: 'decided', outcome: 'Approved' } },

  // ── Ties ──
  ...((): Case[] => {
    const majority = (tie: TaskRuleOptions['on_tie']) => rules({ options: { on_tie: tie }, decisions: [
      { id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'majority', of: 'votes', quorum: 4 } },
      { id: 'r', outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', fraction: 'majority', of: 'votes', quorum: 4 } },
    ] } as any)
    const tied = [b([], 'Approved', 2), b([], 'Rejected', 2)]
    return [
      { name: 'tie 2–2 after everyone voted, tie → a fixed outcome (Rejected)', rules: majority({ action: 'outcome', outcome: 'Rejected' }), buckets: tied, expect: { status: 'decided', outcome: 'Rejected', kind: 'tie' } },
      { name: 'tie 2–2, tie → outcome order (Approved is first)', rules: majority({ action: 'outcome_order' }), buckets: tied, expect: { status: 'decided', outcome: 'Approved', kind: 'tie' } },
      { name: 'tie 2–2, tie → wait: it cannot be met (impossible)', rules: majority({ action: 'wait' }), buckets: tied, expect: { status: 'impossible' } },
      { name: 'plurality tie with "latest": the responder\'s outcome wins', rules: rules({ options: { on_tie: { action: 'latest' } }, decisions: [{ id: 'p', outcome: '$leading', when: { type: 'plurality', quorum: 'all' } }] } as any), buckets: tied, latest: 'Rejected', expect: { status: 'decided', outcome: 'Rejected' } },
      { name: 'plurality tie with "wait": not decided', rules: rules({ options: { on_tie: { action: 'wait' } }, decisions: [{ id: 'p', outcome: '$leading', when: { type: 'plurality', quorum: 'all' } }] } as any), buckets: tied, expect: { status: 'waiting' } },
    ]
  })(),

  // ── Abstain ──
  {
    name: 'abstain: "No opinion" leaves the base — majority of 3 (not 4) is 2',
    rules: rules({ options: { abstain_outcomes: ['No opinion'] }, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'majority' } }] } as any),
    buckets: [b([], 'Approved', 2), b([], 'No opinion', 1), b([], null, 1)],
    expect: { status: 'decided', outcome: 'Approved' },
  },
  {
    name: 'abstain kept in the base: majority of 4 is 3',
    rules: rules({ options: { abstain_outcomes: ['No opinion'], abstain_in_base: true }, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'majority' } }] } as any),
    buckets: [b([], 'Approved', 2), b([], 'No opinion', 1), b([], null, 1)],
    expect: { status: 'waiting' },
  },
  {
    name: 'abstain never wins "the same outcome" (consensus ignores no-opinion)',
    rules: rules({ options: { abstain_outcomes: ['No opinion'] }, decisions: [{ id: 'c', outcome: '$met', when: { type: 'threshold', outcome: '*', fraction: 'all' } }] } as any),
    buckets: [b([], 'Approved', 2), b([], 'No opinion', 1)],
    expect: { status: 'decided', outcome: 'Approved' },
  },

  // ── Overlapping groups ──
  ...((): Case[] => {
    const finLegal = (overlap: 'each_group' | 'once') => rules({ groups: GROUPS, options: { overlap }, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'and', all: [
      { type: 'threshold', outcome: 'Approved', count: 1, group: 'finance' },
      { type: 'threshold', outcome: 'Approved', count: 1, group: 'legal' },
    ] } }] } as any)
    return [
      { name: 'overlap each_group: one person in Finance and Legal satisfies both', rules: finLegal('each_group'), buckets: [b(['finance', 'legal'], 'Approved', 1), b(['finance'], null, 1)], expect: { status: 'decided', outcome: 'Approved' } },
      { name: 'overlap once: one person in both counts once → waits', rules: finLegal('once'), buckets: [b(['finance', 'legal'], 'Approved', 1), b(['finance'], null, 1)], expect: { status: 'waiting' } },
      { name: 'overlap once: a second person (Finance) completes it', rules: finLegal('once'), buckets: [b(['finance', 'legal'], 'Approved', 1), b(['finance'], 'Approved', 1)], expect: { status: 'decided', outcome: 'Approved' } },
      { name: 'overlap once: nobody else can serve the other group → impossible', rules: finLegal('once'), buckets: [b(['finance', 'legal'], 'Approved', 1), b([], null, 4)], expect: { status: 'impossible' } },
    ]
  })(),

  // ── Separation of duties ──
  {
    name: 'self-approval: the starter\'s approval does not count (excluded) and is not in the base',
    rules: rules({ options: { self_approval: 'not_counted' }, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'all' } }] } as any),
    buckets: [b([], 'Approved', 1, { excluded: true }), b([], 'Approved', 2), b([], null, 1)],
    expect: { status: 'waiting' },
  },
  {
    name: 'self-approval: everyone else approving is "everyone"',
    rules: rules({ options: { self_approval: 'not_counted' }, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'all' } }] } as any),
    buckets: [b([], null, 1, { excluded: true }), b([], 'Approved', 3)],
    expect: { status: 'decided', outcome: 'Approved' },
  },

  // ── Deadline on the responses so far ──
  {
    name: 'deadline best effort: the people still waited on no longer count — majority of the 3 who responded',
    rules: rules({ decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', fraction: 'majority' } }] } as any),
    buckets: [b([], 'Approved', 2), b([], 'Rejected', 1), b([], null, 7)],
    bestEffort: true,
    expect: { status: 'decided', outcome: 'Approved' },
  },

  // ── People added later / not taking part ──
  { name: 'a late joiner who counts is just another person (count 3 reached)', rules: approveN(3), buckets: [b([], 'Approved', 2), b([], 'Approved', 1, { stage: 0 })], expect: { status: 'decided', outcome: 'Approved' } },
  { name: 'responses that do not count (uncounted) never decide', rules: approveN(3), buckets: [b([], 'Approved', 2), b([], null, 2)], uncounted: { Approved: 4 }, expect: { status: 'waiting' } },
]

describe('evaluateTaskRules', () => {
  it.each(CASES)('$name', (c) => {
    const result = evaluateTaskRules({ rules: c.rules, tally: { buckets: c.buckets, uncounted: c.uncounted }, outcomes: OUTCOMES, latestOutcome: c.latest ?? null, stage: c.stage, bestEffort: c.bestEffort })
    expect(result.status).toBe(c.expect.status)
    if (c.expect.outcome) expect(result.outcome).toBe(c.expect.outcome)
    if (c.expect.kind) expect(result.decided_by?.kind).toBe(c.expect.kind)
    if (c.expect.advance !== undefined) expect(result.advance_to).toBe(c.expect.advance)
    if (c.expect.waiting) expect(result.waiting_on).toEqual(c.expect.waiting)
  })
})

describe('explainability', () => {
  it('says the state in plain words: counts per condition and whom it waits on', () => {
    const r = rules({ groups: GROUPS, decisions: [{ id: 'a', outcome: 'Approved', when: { type: 'and', all: [
      { type: 'threshold', outcome: 'Approved', count: 5 },
      { type: 'threshold', outcome: 'Approved', count: 1, group: 'legal' },
    ] } }] } as any)
    const result = evaluateTaskRules({ rules: r, tally: { buckets: [b([], 'Approved', 3), b(['legal'], null, 2), b([], null, 4)] }, outcomes: OUTCOMES })
    expect(result.summary).toBe('Approved: 3 of 5 · Legal (Approved): 0 of 1 · waiting on everyone and Legal')
    expect(result.progress).toEqual([
      { label: 'Approved', have: 3, need: 5, met: false },
      { label: 'Legal (Approved)', have: 0, need: 1, met: false, group: 'Legal' },
    ])
  })

  it('records which condition decided it', () => {
    const r = rules({ groups: GROUPS, decisions: [{ id: 'veto', outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1, group: 'legal' } }] } as any)
    const result = evaluateTaskRules({ rules: r, tally: { buckets: [b(['legal'], 'Rejected', 1)] }, outcomes: OUTCOMES })
    expect(result.decided_by).toEqual({ kind: 'decision', id: 'veto', label: 'Rejected as soon as anyone in Legal chooses Rejected' })
    expect(result.summary).toContain('decided Rejected')
  })

  it('describes a whole rule as a sentence for the designer', () => {
    const r = rules({ groups: GROUPS, options: { on_impossible: { action: 'outcome', outcome: 'Rejected', at_start: 'warn' }, self_approval: 'not_counted', deadline: { action: 'outcome', outcome: 'Rejected' } }, decisions: [
      { id: 'veto', outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1, group: 'legal' } },
      { id: 'a', outcome: 'Approved', when: { type: 'or', any: [{ type: 'and', all: [{ type: 'threshold', outcome: 'Approved', count: 3 }, { type: 'threshold', outcome: 'Approved', count: 1, group: 'legal' }] }, { type: 'threshold', outcome: 'Approved', count: 1, group: 'cfo' }] } },
    ] } as any)
    expect(describeTaskRules(r)).toBe(
      'Rejected as soon as anyone in Legal chooses Rejected. Approved when (3 people choose Approved and anyone in Legal chooses Approved) or anyone in CFO chooses Approved. '
      + 'If it can no longer be met: Rejected. The requester\'s response does not count. Not decided by the due date: Rejected.',
    )
  })
})

describe('old completion rules through the new model', () => {
  const legacy = (rule: string, responses: string[], assignees: number, latest: string, meta: Record<string, unknown> = {}) => {
    const order: string[] = []
    for (const o of responses) if (!order.includes(o)) order.push(o)
    return evaluateTaskRules({ rules: legacyTaskRules({ completion_rule: rule, ...meta }, assignees), tally: tallyFromResponses(responses.map((outcome) => ({ outcome })), assignees), outcomes: order, latestOutcome: latest })
  }
  it.each([
    ['first_response', ['approve'], 5, 'approve', {}, 'decided', 'approve'],
    ['all_complete', ['approve'], 3, 'approve', {}, 'waiting', undefined],
    ['all_complete', ['approve', 'reject', 'approve'], 3, 'reject', {}, 'decided', 'approve'],
    ['consensus', ['approve', 'approve'], 5, 'approve', { min_responses: 2 }, 'decided', 'approve'],
    ['consensus', ['approve', 'reject'], 4, 'reject', { min_responses: 2 }, 'waiting', undefined],
    ['consensus', ['approve', 'reject', 'approve', 'reject'], 4, 'reject', { min_responses: 2 }, 'decided', 'approve'],
    ['consensus', ['approve'], 5, 'approve', {}, 'waiting', undefined],
    ['unanimous', ['approve', 'approve'], 2, 'approve', {}, 'decided', 'approve'],
    ['unanimous', ['approve', 'approve', 'reject'], 3, 'reject', {}, 'decided', 'approve'],
    ['unanimous', ['approve'], 2, 'approve', {}, 'waiting', undefined],
    ['custom', ['ok'], 2, 'ok', {}, 'waiting', undefined],
    ['custom', ['ok', 'ok'], 2, 'ok', {}, 'decided', 'ok'],
    ['something_else', [], 3, 'done', {}, 'decided', 'done'],
  ] as const)('%s with %j of %i', (rule, responses, assignees, latest, meta, status, outcome) => {
    const result = legacy(rule, [...responses], assignees, latest, meta)
    expect(result.status).toBe(status)
    if (outcome) expect(result.outcome).toBe(outcome)
  })

  it('unanimous disagreement still marks task_unanimous_failed', () => {
    expect(legacy('unanimous', ['approve', 'approve', 'reject'], 3, 'reject').marks).toBe('unanimous_failed')
  })

  it('first_response: two concurrent first responses → the responder\'s own outcome', () => {
    expect(legacy('first_response', ['approve', 'reject'], 5, 'reject').outcome).toBe('reject')
  })

  it('a step without task_rules runs its completion_rule; with task_rules, the rules', () => {
    expect(effectiveTaskRules({ completion_rule: 'all_complete' }).legacy).toBe('all_complete')
    expect(effectiveTaskRules({ completion_rule: 'all_complete', task_rules: presetTaskRules('majority', { outcomes: OUTCOMES }) }).preset).toBe('majority')
  })
})

describe('presets', () => {
  it.each([
    ['any_one', [b([], 'Rejected', 1), b([], null, 4)], 'decided', 'Rejected'],
    ['all', [b([], 'Approved', 4), b([], null, 1)], 'waiting', undefined],
    ['majority', [b([], 'Approved', 3), b([], null, 2)], 'decided', 'Approved'],
    ['n_of_m', [b([], 'Approved', 1), b([], 'Rejected', 4)], 'decided', 'Rejected'],
    ['consensus', [b([], 'Approved', 5)], 'decided', 'Approved'],
  ] as const)('%s', (preset, buckets, status, outcome) => {
    const r = presetTaskRules(preset, { outcomes: ['Approved', 'Rejected'], n: 2 })
    const result = evaluateTaskRules({ rules: r, tally: { buckets: [...buckets] }, outcomes: ['Approved', 'Rejected'] })
    expect(result.status).toBe(status)
    if (outcome) expect(result.outcome).toBe(outcome)
  })

  it('"2 of role X" builds a group and a threshold on it', () => {
    const r = presetTaskRules('n_of_group', { outcomes: ['Approved', 'Rejected'], n: 2, group: { label: 'Directors', any_of: [{ type: 'role', id: 'director' }] } })
    expect(r.groups[0].label).toBe('Directors')
    expect(describeTaskRules(r)).toContain('Approved when 2 of Directors choose Approved')
  })
})

describe('validation', () => {
  it('flags unknown outcomes, unknown groups and bad numbers', () => {
    const problems = taskRulesProblems({ groups: [], decisions: [
      { outcome: 'Maybe', when: { type: 'threshold', outcome: 'Approved', count: 0, group: 'nobody' } },
      { outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', percent: 140 } },
    ] }, ['Approved', 'Rejected']).map((p) => p.message)
    expect(problems).toEqual(expect.arrayContaining([
      'Decision 1: unknown group "nobody"',
      'Decision 1: the count must be a whole number of at least 1',
      'Decision 1: "Maybe" is not an outcome of this step',
      'Decision 2: the percentage must be between 1 and 100',
    ]))
  })

  it('warns when fewer people match a group than the rule needs', () => {
    const problems = taskRulesProblems({ groups: GROUPS, decisions: [{ outcome: 'Approved', when: { type: 'threshold', outcome: 'Approved', count: 5, group: 'directors' } }] }, ['Approved'], { groupSizes: { directors: 3 } })
    expect(problems).toContainEqual({ level: 'warning', message: 'Only 3 people match Directors; the rule needs 5' })
  })

  it('needs at least one decision and a target for escalation', () => {
    const problems = taskRulesProblems({ groups: [], decisions: [], options: { deadline: { action: 'escalate' } } }, []).map((p) => p.message)
    expect(problems).toContain('Add at least one decision (or stages)')
    expect(problems).toContain('At the due date: choose who it escalates to')
  })
})

describe('maxFlowMeets (overlap once)', () => {
  it('assigns people to groups at most once', () => {
    // Two people both in A and B; A needs 1, B needs 1 → feasible. One person → not.
    expect(maxFlowMeets([2], [1, 1], () => true)).toBe(true)
    expect(maxFlowMeets([1], [1, 1], () => true)).toBe(false)
    expect(maxFlowMeets([1, 1], [1, 1], (i, j) => i === j)).toBe(true)
  })
})

describe('scale', () => {
  it('evaluates 10,000 responders in buckets, not per person (bounded by distinct group combinations)', () => {
    const r = rules({ groups: GROUPS, decisions: [
      { id: 'veto', outcome: 'Rejected', when: { type: 'threshold', outcome: 'Rejected', count: 1, group: 'legal' } },
      { id: 'a', outcome: 'Approved', when: { type: 'and', all: [{ type: 'threshold', outcome: 'Approved', fraction: 'two_thirds' }, { type: 'threshold', outcome: 'Approved', count: 2, group: 'directors' }] } },
    ] } as any)
    const buckets = [b([], 'Approved', 6000), b([], 'Rejected', 1000), b([], null, 2980), b(['directors'], 'Approved', 1), b(['directors'], null, 9), b(['legal'], null, 10)]
    const start = performance.now()
    let result
    for (let i = 0; i < 100; i++) result = evaluateTaskRules({ rules: r, tally: { buckets }, outcomes: OUTCOMES })
    const perEval = (performance.now() - start) / 100
    expect(result!.status).toBe('waiting')
    expect(result!.counts.eligible).toBe(10000)
    expect(perEval).toBeLessThan(5)
  })
})
