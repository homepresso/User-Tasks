/**
 * The unified task list (My tasks + what used to be the Task queue): which
 * of a person's tasks wait for their response and what they can do with them.
 *
 * A task waits for someone's response while:
 *  - assigned to them and awaiting acceptance (tasks.acceptance_status 'pending') → Accept / Decline;
 *  - a collaborative task with their task_assignees row pending → Accept / Decline;
 *  - unassigned and given to one of their teams → Claim;
 *  - unassigned with them as a claim candidate (task_assignees role
 *    'candidate': an AAD group task, lib/tasks/aad-group-runtime.ts) → Claim.
 * Only open tasks (to do / in progress / blocked) can wait.
 *
 * The first two are the person's own tasks: they are in My tasks by default,
 * keep their own status (so any status filter that shows open work shows
 * them) and carry the "Waiting for you to accept" chip (`awaiting_acceptance`).
 * The last two are the queue: display status **Queued**, listed only when the
 * Queued filter is on. The Queued filter matches both kinds (everything that
 * waits for the person). Queued is a display status: never stored in tasks.status.
 *
 * Pure and client-safe (the list reads, the pages and the tests use it).
 */

export const QUEUED_STATUS = 'queued'
export const OPEN_TASK_STATUSES_FOR_QUEUE = ['todo', 'in_progress', 'blocked'] as const

export type QueueAction = 'accept' | 'claim'

export interface QueueScope {
  userId: string
  teamIds: ReadonlySet<string>
  /** Collaborative tasks whose task_assignees row for this person is pending. */
  collabPendingIds: ReadonlySet<string>
  /** Unassigned tasks this person may claim (their task_assignees row has role 'candidate'). */
  claimCandidateIds?: ReadonlySet<string>
}

/** task_assignees.role of someone who may claim an unassigned (AAD group) task. */
export const CLAIM_CANDIDATE_ROLE = 'candidate'

export interface QueueableTask {
  id: string
  status?: string | null
  assignee_id?: string | null
  assigned_team_id?: string | null
  acceptance_status?: string | null
}

/** What the person can do with a queued task, or null when it isn't queued for them. */
export function queueActionFor(task: QueueableTask, scope: QueueScope): QueueAction | null {
  if (!(OPEN_TASK_STATUSES_FOR_QUEUE as readonly string[]).includes(String(task.status ?? ''))) return null
  if (task.assignee_id === scope.userId && task.acceptance_status === 'pending') return 'accept'
  if (!task.assignee_id && scope.claimCandidateIds?.has(task.id)) return 'claim'
  if (scope.collabPendingIds.has(task.id)) return 'accept'
  if (!task.assignee_id && task.assigned_team_id && scope.teamIds.has(task.assigned_team_id)) return 'claim'
  return null
}

/** Chip text of a task assigned to the person that awaits their acceptance. */
export const AWAITING_ACCEPTANCE_LABEL = 'Waiting for you to accept'

/** Assigned to me (or a collaboration of mine) and waiting for me to accept: in My tasks, with the chip. */
export function isAwaitingAcceptance(action: QueueAction | null | undefined): boolean {
  return action === 'accept'
}

/** The status the list shows: Queued for the queue (a task to claim), else the task's own. */
export function displayStatus(task: { status?: string | null }, action: QueueAction | null): string {
  return action === 'claim' ? QUEUED_STATUS : String(task.status ?? '')
}

/**
 * Status filter over display statuses: an empty filter keeps everything.
 * "queued" matches everything that waits for the person (to accept or to
 * claim); a task awaiting acceptance also matches its own status, a task to
 * claim only "queued".
 */
export function matchesStatusFilter(display: string, statuses: readonly string[] | null | undefined, action?: QueueAction | null): boolean {
  if (!statuses?.length) return true
  if (action && statuses.includes(QUEUED_STATUS)) return true
  return statuses.includes(display)
}

/** The task statuses a DB query must fetch so the display-status filter can be applied after. */
export function storedStatusesFor(statuses: readonly string[] | null | undefined): string[] | null {
  if (!statuses?.length) return null
  const stored = new Set(statuses.filter((s) => s !== QUEUED_STATUS))
  if (statuses.includes(QUEUED_STATUS)) for (const s of OPEN_TASK_STATUSES_FOR_QUEUE) stored.add(s)
  return [...stored]
}

/** Sort weight for the calm default: what waits for a response (to accept, then to claim) first, then the existing order. */
export function queuedFirst<T extends { display_status?: string; queue_action?: QueueAction | null }>(rows: T[]): T[] {
  const weight = (row: T) => row.queue_action === 'accept' ? 0 : row.display_status === QUEUED_STATUS || row.queue_action === 'claim' ? 1 : 2
  return rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => {
      const qa = weight(a.row)
      const qb = weight(b.row)
      return qa - qb || a.index - b.index
    })
    .map(({ row }) => row)
}

/** The retired Task queue page's URL lands on the task list filtered to Queued (next.config redirects). */
export const TASK_QUEUE_REDIRECT = { source: '/tasks/queue', destination: '/tasks?status=queued', permanent: false } as const
