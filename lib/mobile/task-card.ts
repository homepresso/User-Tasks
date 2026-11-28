/**
 * What a task card on a phone shows (components/home/mobile-home.tsx and the
 * Forms page): the title, ONE context line and the due date — nothing that
 * would read "Process: —". Pure, so the choice is testable.
 *
 * Context line, most useful first:
 *  - a queued task: what to do with it ("Waiting for you to accept" / "Claim
 *    it for your team"),
 *  - a workflow task: "<process> · <stage>" (the step it is at),
 *  - a team's task: "<team> team",
 *  - otherwise nothing (a personal to-do needs no "Process" label).
 */
export interface MobileTaskInput {
  status: string
  due_date: string | null
  overdue: boolean
  process: { name: string } | null
  stage: string | null
  team: string | null
  action?: 'accept' | 'claim'
}

export interface MobileTaskCardModel {
  context: string | null
  /** The due date's tone: overdue (danger), today / within a day (warning), later, or none. */
  due: 'overdue' | 'soon' | 'later' | null
}

const DAY_MS = 86_400_000

export function mobileTaskCard(task: MobileTaskInput, now: Date = new Date()): MobileTaskCardModel {
  let context: string | null = null
  if (task.action === 'accept') context = 'Waiting for you to accept'
  else if (task.action === 'claim') context = task.team ? `Claim it for the ${task.team} team` : 'Claim it for your team'
  else if (task.process?.name) context = [task.process.name, task.stage].filter(Boolean).join(' · ')
  else if (task.team) context = `${task.team} team`

  let due: MobileTaskCardModel['due'] = null
  if (task.due_date && !['completed', 'cancelled'].includes(task.status)) {
    const at = new Date(task.due_date).getTime()
    if (Number.isFinite(at)) {
      if (task.overdue || at < now.getTime()) due = 'overdue'
      else if (at - now.getTime() <= DAY_MS) due = 'soon'
      else due = 'later'
    }
  }
  return { context, due }
}

/**
 * The Home summary on a phone: the one-line headline under the greeting
 * ("3 tasks need you · 1 overdue"), from the task metrics read.
 */
export function needsYouHeadline(open: number, overdue: number, queued = 0): string {
  const total = Math.max(0, open) + Math.max(0, queued)
  if (total === 0) return 'Nothing needs you right now'
  const head = `${total} ${total === 1 ? 'task needs' : 'tasks need'} you`
  return overdue > 0 ? `${head} · ${overdue} overdue` : head
}

/**
 * The My tasks card's grey line on a phone. Every task there is mine, so my
 * own name is noise, and the workspace name only tells tasks apart in the
 * "All organizations" view (no current workspace). What's left: who else it
 * is with (a task I collaborate on or follow up) and the workspace when
 * several are mixed.
 */
export function myTaskCardMeta(
  task: { tenantName?: string | null; assigneeId?: string | null; assigneeName?: string | null },
  viewer: { userId: string | null; unifiedView: boolean },
): string {
  const parts: string[] = []
  if (viewer.unifiedView && task.tenantName) parts.push(task.tenantName)
  if (task.assigneeName && task.assigneeId && task.assigneeId !== viewer.userId) parts.push(task.assigneeName)
  return parts.join(' · ')
}
