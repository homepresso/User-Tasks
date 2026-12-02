/**
 * Live polling of a run's page (process view, timeline).
 *
 * Interval: ~4 s while the run moves, 5 s while it waits on people, off once
 * finished; each poll that brought nothing new doubles it (up to 16 s / 30 s),
 * and anything new starts again from the base. Nothing is polled while the
 * page is hidden (React Query's interval does not run in the background, and
 * the page refetches when it gets focus again).
 *
 * Process view protocol (automations.processView): the page sends what it
 * already has (`known`: definition key, run state key, last log time) and
 * merges the answer into its previous one (mergeProcessView): parts the
 * server left out (`unchanged`) are kept, logs after the last one are
 * appended.
 */

const RUNNING = new Set(['running', 'pending', 'queued'])
const WAITING = new Set(['waiting_for_event', 'waiting', 'paused'])

/** Base intervals and caps (ms). */
export const POLL_MS = { running: 4_000, runningMax: 16_000, waiting: 5_000, waitingMax: 30_000 } as const

/** Poll interval for a run: by status, backing off while polls bring nothing new (`unchangedPolls`). */
export function processViewPollMs(status: unknown, unchangedPolls = 0): number | false {
  if (typeof document !== 'undefined' && document.hidden) return false
  const n = Math.max(0, Math.min(10, Math.floor(unchangedPolls) || 0))
  if (RUNNING.has(status as string)) return Math.min(POLL_MS.running * 2 ** n, POLL_MS.runningMax)
  if (WAITING.has(status as string)) return Math.min(POLL_MS.waiting * 2 ** n, POLL_MS.waitingMax)
  return false
}

/* eslint-disable @typescript-eslint/no-explicit-any -- run rows as the server read them */

export interface ProcessViewKnown {
  definitionKey?: string
  runKey?: string
  logsAfter?: string
}

/** What the page has, for the next poll (none before the first answer). */
export function processViewKnown(previous: any): ProcessViewKnown | undefined {
  if (!previous || !previous.run) return undefined
  const known: ProcessViewKnown = {}
  if (typeof previous.definitionKey === 'string') known.definitionKey = previous.definitionKey
  if (typeof previous.runKey === 'string') known.runKey = previous.runKey
  const logs: any[] = Array.isArray(previous.logs) ? previous.logs : []
  const last = logs.length ? logs[logs.length - 1]?.created_at : null
  if (typeof last === 'string') known.logsAfter = last
  return Object.keys(known).length ? known : undefined
}

/**
 * The page's data after a poll: the answer, with the parts the server left
 * out taken from the previous data, logs appended in incremental mode, and
 * `_unchanged` = how many polls in a row brought nothing new (backoff).
 */
export function mergeProcessView(previous: any, next: any): any {
  if (!next) return next
  const unchanged: string[] = Array.isArray(next.unchanged) ? next.unchanged : []
  if (!previous || !previous.run || !next.run || previous.run.id !== next.run.id) {
    return { ...next, _unchanged: 0 }
  }
  const workflow = unchanged.includes('definition')
    ? { ...next.workflow, nodes: previous.workflow?.nodes, edges: previous.workflow?.edges, swimlanes: previous.workflow?.swimlanes ?? next.workflow?.swimlanes, sections: previous.workflow?.sections ?? next.workflow?.sections }
    : next.workflow
  const run = unchanged.includes('run')
    ? { ...next.run, execution_trace: previous.run.execution_trace, node_results: previous.run.node_results, variables: previous.run.variables, pause_variables: 'pause_variables' in next.run ? next.run.pause_variables : previous.run.pause_variables }
    : next.run
  const newLogs: any[] = Array.isArray(next.logs) ? next.logs : []
  let logs = newLogs
  if (next.logsMode === 'after') {
    const prevLogs: any[] = Array.isArray(previous.logs) ? previous.logs : []
    const seen = new Set(prevLogs.map((l) => l?.id))
    const added = newLogs.filter((l) => !seen.has(l?.id))
    logs = added.length ? [...prevLogs, ...added] : prevLogs
  }
  const compareRun = unchanged.includes('compare') ? previous.compareRun ?? null : next.compareRun
  const changed = next.runKey !== previous.runKey
    || logs.length !== (previous.logs?.length ?? 0)
    || !unchanged.includes('definition')
    || JSON.stringify(next.tasks ?? []) !== JSON.stringify(previous.tasks ?? [])
    || (next.run?.title ?? null) !== (previous.run?.title ?? null)
    || (next.run?.sla_status ?? null) !== (previous.run?.sla_status ?? null)
    || JSON.stringify(run?.pause_variables ?? null) !== JSON.stringify(previous.run?.pause_variables ?? null)
  return { ...next, workflow, run, logs, compareRun, _unchanged: changed ? 0 : (previous._unchanged ?? 0) + 1 }
}

/**
 * Polls in a row that brought nothing new, for answers merged whole (the
 * timeline): 0 when `next` differs from `previous` (ignoring the counter).
 */
export function unchangedPolls(previous: any, next: any): number {
  if (!previous || !next) return 0
  const { _unchanged: count = 0, ...before } = previous
  const { _unchanged: _ignored, ...after } = next
  return JSON.stringify(before) === JSON.stringify(after) ? count + 1 : 0
}
