import { z } from 'zod'
import { isoDateTime } from '@/lib/zod-datetime'
import { QUEUE_PRIORITIES, type QueuePriority } from '@/lib/tasks/queue-rules'
import { getDb, hasPerm, ServiceError, type ServiceContext } from '../context'
import * as tasksService from '../tasks'
import { serviceRoleClient } from '../_shared'
import { enrichTrackerTasks, searchTrackerTasks, TRACKER_TASK_SELECT } from '../task-tracker'
import { withUnread } from '../task-reads'
import { activeMemberUsers, check, defineRead, id, NO_ARGS, type UiRead } from './define'
import { getTaskRuleProgress } from '../task-rules'
import { CLAIM_CANDIDATE_ROLE, displayStatus, isAwaitingAcceptance, matchesStatusFilter, QUEUED_STATUS, queueActionFor, queuedFirst, storedStatusesFor } from '@/lib/tasks/unified-list'
import { invalidTaskStatusMessage } from '@/lib/tasks/status-filter'

/* eslint-disable @typescript-eslint/no-explicit-any -- rows as the browser read them */

/**
 * Tasks: list, detail (+ collaborators, effort log, dependencies), queue,
 * assigned-by-me, subtasks and the pickers the task screens use.
 */

const TASK_VIEW = ['tasks.view_own', 'tasks.view_all'] as const

/** Row columns of the server-side search views (components/tasks/task-search-list.tsx). */
const TASK_SEARCH_COLUMNS = `id, title, status, priority, due_date, completed_at, outcome, created_at, updated_at, assignee_id, workflow_id, workflow_run_id, tags,
  progress_pct, child_count, completed_child_count, workflow:workflows(id, name), assignee:users!tasks_assignee_id_fkey(id, display_name, email)`
// Subtasks expand inline in the task list and in the queue.
const TASK_OR_QUEUE_VIEW = ['tasks.view_own', 'tasks.view_all', 'tasks.manage_queue'] as const

const search = z.string().max(200)
const statusList = z.array(z.string().max(50)).max(20)
/** task_priority values (another value is a 400, not a database error). */
const priorityList = z.array(z.enum(QUEUE_PRIORITIES as unknown as [QueuePriority, ...QueuePriority[]])).max(20)
const column = z.string().regex(/^[a-z_]+$/).max(64)
const isoTime = isoDateTime()

// List columns (no deleted/scheduling internals); one joined query for the
// tenant badge and assignee/assigner names.
const TASK_LIST_COLUMNS = `
  id, tenant_id, parent_task_id, title, description, status, priority, sequence,
  assignee_id, assigner_id, due_date, started_at, completed_at,
  estimated_effort_assigner, estimated_effort_assignee, actual_effort, progress_pct,
  child_count, completed_child_count, allow_reassign, allow_escalate, allow_delegate,
  workflow_source_id, workflow_step_id, metadata, tags, created_at, updated_at,
  outcome, available_outcomes, acceptance_status, is_workflow_task, event_id, workflow_run_id,
  actioned_by, actioned_at,
  tenant:tenants(id, name, slug, branding),
  assignee:users!tasks_assignee_id_fkey(
    id, display_name, avatar_url
  ),
  assigner:users!tasks_assigner_id_fkey(
    id, display_name
  )
`

const QUEUE_COLUMNS = `*, tenant:tenants(id, name, slug, branding), assigner:users!tasks_assigner_id_fkey(id, display_name, avatar_url, email)`
const QUEUE_BUCKET_LIMIT = 100

/**
 * The workspace task lists are scoped to: always the context's resolved
 * workspace (current, else home; an inactive membership is refused when the
 * context is built). The combined "All organizations" view is retired — a
 * NULL users.current_tenant_id no longer widens any list (B3): RLS alone
 * spans every member workspace when the resolved one is unusable, so lists
 * filter explicitly.
 */
function listTenantId(ctx: ServiceContext): string {
  return ctx.tenantId
}

type TaskRef = { id: string; title: string; status: string }

function embeddedTask(row: any, key: string): TaskRef | null {
  const t = Array.isArray(row[key]) ? row[key][0] : row[key]
  return t ? { id: t.id, title: t.title, status: t.status } : null
}

/** Shown for a blocker the caller may not open (task visibility rule: RLS hides its row). */
export const HIDDEN_BLOCKER_TITLE = "A task you can't open"

/**
 * Blockers of a task the caller can see whose own row RLS hides (the task
 * visibility rule, 20270202110000): the dependency still holds, so they are
 * listed — status only, no title — instead of silently dropped. The rows come
 * from the caller's RLS read of task_dependencies (visible only when the
 * task itself is), so only those blocker ids are looked up.
 */
async function withHiddenBlockers(ctx: ServiceContext, rows: any[]): Promise<TaskRef[]> {
  const visible = rows.map((r) => embeddedTask(r, 'blocker')).filter(Boolean) as TaskRef[]
  const hidden = rows.filter((r) => !embeddedTask(r, 'blocker') && r.depends_on_task_id).map((r) => String(r.depends_on_task_id))
  if (!hidden.length) return visible
  const admin = await serviceRoleClient(ctx) as any
  let query = admin.from('tasks').select('id, status').in('id', hidden).is('deleted_at', null)
  if (ctx.tenantId) query = query.eq('tenant_id', ctx.tenantId)
  const { data } = await query
  return [...visible, ...((data ?? []) as any[]).map((t) => ({ id: String(t.id), title: HIDDEN_BLOCKER_TITLE, status: String(t.status) }))]
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MINE_LIMIT = 250
/** Collaborators tasks.collaborators lists (plus the caller's own row). */
const COLLABORATORS_SHOWN = 50

/** The teams the user belongs to in this workspace (user_teams, plus the legacy users.team_id when it is one of this workspace's teams). */
async function myTeamIds(db: any, userId: string, tenantId: string): Promise<string[]> {
  const memberships = db.from('user_teams').select('team_id, team:teams!inner(tenant_id)').eq('user_id', userId).eq('team.tenant_id', tenantId)
  const [{ data: rows }, { data: profile }] = await Promise.all([
    memberships,
    db.from('users').select('team_id').eq('id', userId).maybeSingle(),
  ])
  const ids = new Set<string>(((rows ?? []) as any[]).map((m) => m.team_id).filter(Boolean))
  if (profile?.team_id && UUID_RE.test(profile.team_id) && !ids.has(profile.team_id)) {
    const { data: legacy } = await db.from('teams').select('id').eq('id', profile.team_id).eq('tenant_id', tenantId).maybeSingle()
    if (legacy?.id) ids.add(profile.team_id)
  }
  return [...ids].filter((t) => UUID_RE.test(t))
}

/**
 * The unified My tasks list (tasks.list with mine): the caller's tasks
 * (awaiting acceptance included) plus, with the Queued filter, the queue;
 * display status derived (lib/tasks/unified-list.ts).
 */
async function listMine(ctx: ServiceContext, filters: {
  status?: string[]; priority?: string[]; tenantId?: string | null; dueBefore?: string; dueBy?: string
  search?: string; sortBy?: string; sortDir?: 'asc' | 'desc'
}): Promise<any[]> {
  const userId = ctx.actorId
  if (!userId) return []
  const db = getDb(ctx) as any
  // Another workspace's list is never served (open it by switching workspace).
  if (filters.tenantId && filters.tenantId !== ctx.tenantId) return []
  const tenantId = listTenantId(ctx)

  const collab = db.from('task_assignees').select('task_id, role').eq('user_id', userId).eq('acceptance_status', 'pending').eq('tenant_id', tenantId).limit(500)
  const [teams, { data: collabRows }] = await Promise.all([myTeamIds(db, userId, tenantId), collab])
  const pendingRows = ((collabRows ?? []) as any[]).filter((r) => typeof r.task_id === 'string' && UUID_RE.test(r.task_id))
  const collabIds: string[] = pendingRows.map((r) => r.task_id)
  // AAD group claim candidates: Claim rather than Accept (lib/tasks/unified-list.ts).
  const candidateIds: string[] = pendingRows.filter((r) => r.role === CLAIM_CANDIDATE_ROLE).map((r) => r.task_id)

  // My tasks: everything assigned to me (awaiting my acceptance included) and
  // my pending collaborations. The queue (my teams' unclaimed tasks, claim
  // candidacies) only joins when the Queued filter asks for it.
  const withQueue = Boolean(filters.status?.includes(QUEUED_STATUS))
  const queueTeams = withQueue ? teams : []
  const queueCandidates = withQueue ? candidateIds : []
  const acceptIds = withQueue ? collabIds : collabIds.filter((taskId) => !candidateIds.includes(taskId))
  const parts = [`assignee_id.eq.${userId}`]
  if (queueTeams.length) parts.push(`and(assignee_id.is.null,assigned_team_id.in.(${queueTeams.join(',')}))`)
  if (acceptIds.length) parts.push(`id.in.(${acceptIds.join(',')})`)

  let q = db
    .from('tasks')
    .select(`${TASK_LIST_COLUMNS}, assigned_team_id, assignment_mode`)
    .is('parent_task_id', null)
    .is('deleted_at', null)
    .or(parts.join(','))

  const stored = storedStatusesFor(filters.status)
  if (stored) q = q.in('status', stored)
  if (filters.priority?.length) q = q.in('priority', filters.priority)
  q = q.eq('tenant_id', tenantId)
  if (filters.search) q = q.ilike('title', `%${filters.search}%`)
  if (filters.dueBefore) q = q.lt('due_date', filters.dueBefore)
  if (filters.dueBy) q = q.lte('due_date', filters.dueBy)

  const sortBy = filters.sortBy === 'sequence' ? 'sequence' : (filters.sortBy ?? 'due_date')
  q = q.order(sortBy, { ascending: filters.sortDir !== 'desc', nullsFirst: false }).order('id')

  const rows = (check(await q.limit(MINE_LIMIT)) ?? []) as any[]
  const scope = { userId, teamIds: new Set(queueTeams), collabPendingIds: new Set(acceptIds), claimCandidateIds: new Set(queueCandidates) }
  const shaped = rows
    .map((row) => {
      const action = queueActionFor(row, scope)
      // awaiting_acceptance: assigned to me (or my collaboration) and waiting for me to accept — the "Waiting for you to accept" chip.
      return { ...row, display_status: displayStatus(row, action), queue_action: action, awaiting_acceptance: isAwaitingAcceptance(action) }
    })
    .filter((row) => matchesStatusFilter(row.display_status, filters.status, row.queue_action))
  // Default order (due date): what waits for a response surfaces first.
  // unread: not opened since it became mine (lib/tasks/unread.ts), one query for the page.
  return withUnread(ctx, sortBy === 'due_date' && filters.sortDir !== 'desc' ? queuedFirst(shaped) : shaped)
}

export const reads = {
  /**
   * Top-level task list (50 rows). Due-range cutoffs come from the browser
   * (its local day/week/month); the current workspace filter is resolved here.
   */
  'tasks.list': defineRead({
    args: z.object({
      status: statusList.optional(),
      priority: priorityList.optional(),
      tenantId: id.nullish(),
      dueBefore: isoTime.optional(),
      dueBy: isoTime.optional(),
      assigneeId: id.nullish(),
      search: search.optional(),
      sortBy: column.optional(),
      sortDir: z.enum(['asc', 'desc']).optional(),
      /**
       * The unified My tasks list: everything assigned to the caller
       * (those awaiting their acceptance included: awaiting_acceptance true,
       * queue_action 'accept', their own display_status) and their pending
       * collaborations. With 'queued' in the status filter also the queue —
       * their teams' unclaimed tasks and claim candidacies (display_status
       * 'queued', queue_action 'claim'); 'queued' matches everything that
       * waits for the caller (lib/tasks/unified-list.ts).
       */
      mine: z.boolean().optional(),
    }),
    perm: TASK_VIEW,
    run: async (ctx, filters) => {
      // task_status values only (+ `queued` for the unified My tasks list): another is a 400, not a database error.
      const badStatus = invalidTaskStatusMessage(filters.status, filters.mine ? [QUEUED_STATUS] : [])
      if (badStatus) throw ServiceError.validation(badStatus)
      if (filters.mine) return listMine(ctx, filters)
      // Always the current workspace (also lets the planner use idx_tasks_tenant_created).
      if (filters.tenantId && filters.tenantId !== ctx.tenantId) return [] as any[]
      const tenantId = listTenantId(ctx)

      let q = (getDb(ctx) as any)
        .from('tasks')
        .select(TASK_LIST_COLUMNS)
        .is('parent_task_id', null)
        .is('deleted_at', null)
      // Someone else's tasks awaiting acceptance aren't theirs yet; my own are (they show with the chip).
      if (!(filters.assigneeId && filters.assigneeId === ctx.actorId)) q = q.neq('acceptance_status', 'pending')

      if (filters.status?.length) q = q.in('status', filters.status)
      if (filters.priority?.length) q = q.in('priority', filters.priority)
      q = q.eq('tenant_id', tenantId)
      if (filters.search) q = q.ilike('title', `%${filters.search}%`)
      if (filters.assigneeId) q = q.eq('assignee_id', filters.assigneeId)
      if (filters.dueBefore) q = q.lt('due_date', filters.dueBefore)
      if (filters.dueBy) q = q.lte('due_date', filters.dueBy)

      const sortBy = filters.sortBy === 'sequence' ? 'sequence' : (filters.sortBy ?? 'due_date')
      q = q.order(sortBy, { ascending: filters.sortDir !== 'desc', nullsFirst: false })

      return withUnread(ctx, (check(await q.limit(50)) ?? []) as any[])
    },
  }),

  /** Task detail: the tree (RPC) plus tenant badge, assignee/assigner names and workflow source. */
  /**
   * Server-side search (lib/services/task-search.ts — the one implementation the
   * embeddable task list uses too): the "Open | Completed | All" views of My
   * tasks and Following, one keyset page at a time (search, completed window,
   * sort incl. completed date; count capped at 1,000).
   */
  'tasks.search': defineRead({
    args: z.object({
      tab: z.enum(['mine', 'following']),
      status: z.enum(['open', 'completed', 'any']),
      search: search.optional(),
      priority: statusList.optional(),
      completedFrom: isoTime.optional(),
      completedTo: isoTime.optional(),
      sort: z.enum(['due', 'priority', 'created', 'updated', 'completed', 'title']).optional(),
      dir: z.enum(['asc', 'desc']).optional(),
      size: z.number().int().min(1).max(50).optional(),
      cursor: z.string().max(600).regex(/^[A-Za-z0-9_-]*$/).nullish(),
      page: z.number().int().min(1).max(10_000).optional(),
    }),
    perm: TASK_VIEW,
    run: async (ctx, args) => {
      const { searchTasks } = await import('../task-search')
      const r = await searchTasks(ctx, {
        tab: args.tab, status: args.status, q: args.search, priority: args.priority,
        completed: args.completedFrom || args.completedTo ? { from: args.completedFrom ?? null, to: args.completedTo ?? null } : null,
        sort: args.sort ?? (args.status === 'open' ? 'due' : 'completed'), dir: args.dir ?? (args.status === 'open' ? 'asc' : 'desc'),
        size: args.size ?? 25, cursor: args.cursor ?? null, page: args.page ?? 1, columns: TASK_SEARCH_COLUMNS,
      })
      return { tasks: await withUnread(ctx, r.rows), total: r.total, capped: r.capped, nextCursor: r.nextCursor }
    },
  }),
  'tasks.detail': defineRead({
    args: z.object({ id }),
    perm: TASK_VIEW,
    run: async (ctx, { id }) => {
      const tree = await tasksService.getTaskTree(ctx, id)
      if (!tree) return null
      const treeData = tree as any
      const db = getDb(ctx) as any
      // Fields prefilled from the trigger's record show it as it is now, unless already edited (lib/forms/live-prefill.ts).
      if (treeData.task?.metadata?.live_prefill || treeData.task?.metadata?.workflow_templates) {
        const { refreshTaskLivePrefill } = await import('../task-live-prefill')
        treeData.task = await refreshTaskLivePrefill(ctx, treeData.task)
      }
      const task = treeData.task
      // getTaskTree also opens tasks shared by an invite (read only): adding subtasks needs real reach.
      const reachable = tasksService.requireTaskReach({ ...ctx, tenantId: String(task.tenant_id) }, id).then(() => true, () => false)
      const [depth, tenantResult, assigneeResult, assignerResult, wsResult, canReach] = await Promise.all([
        task.parent_task_id ? tasksService.taskDepth(ctx, task) : Promise.resolve(0),
        db.from('tenants').select('id, name, slug, branding').eq('id', task.tenant_id).maybeSingle(),
        task.assignee_id
          ? db.from('users').select('display_name').eq('id', task.assignee_id).maybeSingle()
          : Promise.resolve({ data: null }),
        task.assigner_id
          ? db.from('users').select('display_name').eq('id', task.assigner_id).maybeSingle()
          : Promise.resolve({ data: null }),
        task.workflow_source_id
          ? db.from('workflow_sources').select('engine_type, display_name').eq('id', task.workflow_source_id).maybeSingle()
          : Promise.resolve({ data: null }),
        reachable,
      ])
      return {
        treeData,
        tenant: tenantResult.data as any,
        assigneeName: (assigneeResult.data?.display_name ?? null) as string | null,
        assignerName: (assignerResult.data?.display_name ?? null) as string | null,
        workflowSource: wsResult.data as any,
        /** How many levels down this task is, and whether the person may add subtasks here (lib/services/tasks canAddSubtask). */
        subtaskDepth: depth,
        canAddSubtasks: tasksService.canAddSubtask({
          canComplete: hasPerm(ctx, 'tasks.complete'), reachable: canReach,
          closed: task.status === 'completed' || task.status === 'cancelled', depth,
        }),
      }
    },
  }),

  /** The task rule's state in plain words, counts and who it waits on (lib/services/task-rules.ts); null when it has none. */
  'tasks.ruleProgress': defineRead({
    args: z.object({ taskId: id }),
    perm: TASK_VIEW,
    run: (ctx, { taskId }) => getTaskRuleProgress(ctx, taskId),
  }),

  'tasks.collaborators': defineRead({
    args: z.object({ taskId: id }),
    perm: TASK_VIEW,
    // Bounded: a task given to everyone has thousands of collaborators. The
    // first COLLABORATORS_SHOWN, the caller's own row wherever it is, and on
    // each row `collaborator_total` (how many there are in all).
    run: async (ctx, { taskId }) => {
      const db = getDb(ctx) as any
      const [{ data }, { count }, mineResult] = await Promise.all([
        db.from('task_assignees').select('*, user:users(id, display_name, avatar_url, email)').eq('task_id', taskId).order('created_at').order('id').limit(COLLABORATORS_SHOWN),
        db.from('task_assignees').select('id', { count: 'exact', head: true }).eq('task_id', taskId),
        ctx.actorId
          ? db.from('task_assignees').select('*, user:users(id, display_name, avatar_url, email)').eq('task_id', taskId).eq('user_id', ctx.actorId).limit(1)
          : Promise.resolve({ data: [] }),
      ])
      const rows = (data ?? []) as any[]
      for (const own of (mineResult.data ?? []) as any[]) if (!rows.some((r) => r.id === own.id)) rows.push(own)
      const total = Math.max(count ?? 0, rows.length)
      return rows.map((r) => ({ ...r, collaborator_total: total }))
    },
  }),

  /** Latest 20 actual/timer effort entries (effort box log). */
  'tasks.effortEntries': defineRead({
    args: z.object({ taskId: id }),
    perm: TASK_VIEW,
    run: async (ctx, { taskId }) => {
      const { data } = await (getDb(ctx) as any)
        .from('effort_records')
        .select('*, user:users(display_name)')
        .eq('task_id', taskId)
        .in('record_type', ['actual', 'timer_entry'])
        .order('created_at', { ascending: false })
        .limit(20)
      return (data ?? []) as any[]
    },
  }),

  /** Blocking dependencies in both directions. */
  'tasks.dependencies': defineRead({
    args: z.object({ taskId: id }),
    perm: TASK_VIEW,
    run: async (ctx, { taskId }) => {
      const db = getDb(ctx) as any
      const [{ data: up }, { data: down }] = await Promise.all([
        db.from('task_dependencies')
          .select('depends_on_task_id, blocker:tasks!task_dependencies_depends_on_task_id_fkey(id, title, status)')
          .eq('task_id', taskId),
        db.from('task_dependencies')
          .select('task_id, blocked:tasks!task_dependencies_task_id_fkey(id, title, status)')
          .eq('depends_on_task_id', taskId),
      ])
      return {
        blockedBy: await withHiddenBlockers(ctx, (up ?? []) as any[]),
        blocks: ((down ?? []) as any[]).map((r) => embeddedTask(r, 'blocked')).filter(Boolean) as TaskRef[],
      }
    },
  }),

  /** Open blockers of a task (completion dialog's warn-with-override). */
  'tasks.openBlockers': defineRead({
    args: z.object({ taskId: id }),
    perm: TASK_VIEW,
    run: async (ctx, { taskId }) => {
      const { data } = await (getDb(ctx) as any)
        .from('task_dependencies')
        .select('depends_on_task_id, blocker:tasks!task_dependencies_depends_on_task_id_fkey(id, title, status)')
        .eq('task_id', taskId)
      return (await withHiddenBlockers(ctx, (data ?? []) as any[]))
        .filter((t) => !['completed', 'cancelled'].includes(t.status))
        .map((t) => ({ id: t.id, title: t.title }))
    },
  }),

  /**
   * Open tasks to link as a dependency (picker, 8 newest matching). People
   * with task oversight (tasks.view_all / tasks.manage_queue) search the
   * workspace; everyone else the tasks they can see (search_visible_tasks →
   * task_view_access: their own, their team's and reports', ones they
   * assigned, and ones shared with them by an invite).
   */
  'tasks.dependencyCandidates': defineRead({
    args: z.object({ excludeTaskId: id, search: search.optional() }),
    perm: TASK_VIEW,
    run: async (ctx, { excludeTaskId, search }) => {
      const broad = ctx.permissions === null || ctx.permissions.has('tasks.view_all') || ctx.permissions.has('tasks.manage_queue')
      if (!broad && ctx.actorId) {
        const db = getDb(ctx) as any
        // Until 20270105000000 is applied (no such function) the workspace search below answers.
        const { data, error } = typeof db.rpc === 'function'
          ? await db.rpc('search_visible_tasks', {
            p_user_id: ctx.actorId, p_tenant_id: listTenantId(ctx), p_search: search?.trim() || null, p_exclude: excludeTaskId, p_limit: 8,
          })
          : { data: null, error: { message: 'no rpc' } }
        if (!error) return (Array.isArray(data) ? data : []).map((t: any) => ({ id: String(t.id), label: String(t.title ?? '') }))
      }
      let q = (getDb(ctx) as any)
        .from('tasks')
        .select('id, title, status')
        .neq('id', excludeTaskId)
        .is('deleted_at', null)
        .not('status', 'in', '(completed,cancelled)')
        .order('created_at', { ascending: false })
        .limit(8)
      if (search?.trim()) q = q.ilike('title', `%${search.trim()}%`)
      const { data } = await q
      return ((data ?? []) as any[]).map((t) => ({ id: t.id as string, label: t.title as string }))
    },
  }),

  'tasks.subtasks': defineRead({
    args: z.object({ parentTaskId: id }),
    perm: TASK_OR_QUEUE_VIEW,
    run: async (ctx, { parentTaskId }) => (check(await (getDb(ctx) as any)
      .from('tasks')
      .select('id, title, status, priority, due_date, sequence')
      .eq('parent_task_id', parentTaskId)
      .is('deleted_at', null)
      .order('sequence', { ascending: true })
      .limit(51)) ?? []) as any[],
  }),

  /**
   * The signed-in user's queue: pending acceptance (direct + collaborative),
   * open workflow tasks for them and for their team. Overdue first.
   *
   * @deprecated The app no longer uses it: My tasks (tasks.list with mine)
   * shows these tasks with status Queued. Kept for existing callers.
   */
  'tasks.queue': defineRead({
    args: NO_ARGS,
    perm: 'tasks.manage_queue',
    run: async (ctx) => {
      const userId = ctx.actorId
      if (!userId) return { tasks: [] as any[], hasMore: false }
      const db = getDb(ctx) as any

      const { data: profile } = await db.from('users').select('team_id').eq('id', userId).maybeSingle()
      const teamId = profile?.team_id

      const queries = [
        // Direct pending acceptance
        db.from('tasks').select(QUEUE_COLUMNS)
          .eq('assignee_id', userId).eq('acceptance_status', 'pending')
          .is('parent_task_id', null).is('deleted_at', null)
          .order('created_at', { ascending: false }).limit(QUEUE_BUCKET_LIMIT),
        // Collab pending
        db.from('task_assignees').select('task_id')
          .eq('user_id', userId).eq('acceptance_status', 'pending')
          .limit(QUEUE_BUCKET_LIMIT),
        // Workflow tasks assigned to user (todo/in_progress, not yet accepted for later)
        db.from('tasks').select(QUEUE_COLUMNS)
          .eq('assignee_id', userId).eq('is_workflow_task', true)
          .in('status', ['todo', 'in_progress'])
          .neq('acceptance_status', 'accepted')
          .is('deleted_at', null)
          .order('created_at', { ascending: false }).limit(QUEUE_BUCKET_LIMIT),
      ]
      // Team tasks (workflow tasks assigned to user's team)
      if (teamId) {
        queries.push(
          db.from('tasks').select(QUEUE_COLUMNS)
            .eq('assigned_team_id', teamId).eq('is_workflow_task', true)
            .in('status', ['todo', 'in_progress'])
            .neq('acceptance_status', 'accepted')
            .is('deleted_at', null)
            .order('created_at', { ascending: false }).limit(QUEUE_BUCKET_LIMIT),
        )
      }

      const results = await Promise.all(queries)
      const [directResult, collabResult, workflowResult, teamResult] = results

      // Surface truncation instead of silently dropping overflow.
      const hasMore = results.some((result: any) => (result?.data?.length ?? 0) >= QUEUE_BUCKET_LIMIT)

      const tasks: any[] = directResult.data ?? []
      const seen = new Set(tasks.map((t: any) => t.id))
      for (const t of (workflowResult.data ?? [])) {
        if (!seen.has(t.id)) { tasks.push(t); seen.add(t.id) }
      }
      for (const t of (teamResult?.data ?? [])) {
        if (!seen.has(t.id)) { tasks.push(t); seen.add(t.id) }
      }
      const collabIds = (collabResult.data ?? []).map((a: any) => a.task_id).filter((taskId: string) => !seen.has(taskId))
      if (collabIds.length > 0) {
        const { data } = await db.from('tasks').select(QUEUE_COLUMNS).in('id', collabIds).is('deleted_at', null)
        for (const t of data ?? []) { if (!seen.has(t.id)) { tasks.push(t); seen.add(t.id) } }
      }

      // Overdue first, then newest.
      const now = new Date()
      tasks.sort((a: any, b: any) => {
        const aOverdue = a.due_date && new Date(a.due_date) < now && a.status !== 'completed'
        const bOverdue = b.due_date && new Date(b.due_date) < now && b.status !== 'completed'
        if (aOverdue && !bOverdue) return -1
        if (!aOverdue && bOverdue) return 1
        return new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      })

      return { tasks, hasMore }
    },
  }),

  /**
   * Tasks the signed-in user assigned to others (or their team members'),
   * with subtasks, recent activity, collaborators and each assignee's queue
   * rank. Search runs here over the enriched rows.
   */
  'tasks.assigned': defineRead({
    args: z.object({
      status: statusList.optional(),
      priority: statusList.optional(),
      search: search.optional(),
      sortBy: column.optional(),
      scope: z.enum(['assigned_by_me', 'team_members', 'all']).optional(),
      teamId: id.optional(),
    }),
    perm: 'tasks.view_all',
    run: async (ctx, filters) => {
      const userId = ctx.actorId
      if (!userId) return [] as any[]
      const db = getDb(ctx) as any
      const tenantId = listTenantId(ctx)
      const scope = filters.scope ?? 'assigned_by_me'

      let q = db
        .from('tasks')
        .select(TRACKER_TASK_SELECT)
        .is('parent_task_id', null)
        .is('deleted_at', null)
      // The current workspace only (index-friendly, and never another workspace's rows).
      q = q.eq('tenant_id', tenantId)

      if (scope === 'assigned_by_me') {
        q = q.eq('assigner_id', userId).neq('assignee_id', userId)
      } else if (scope === 'team_members') {
        let memberIds: string[] = []
        if (filters.teamId) {
          const { data: memberships } = await db.from('user_teams').select('user_id').eq('team_id', filters.teamId)
          memberIds = (memberships ?? []).map((row: any) => row.user_id).filter(Boolean)
        } else {
          const { data: myTeams } = await db.from('user_teams').select('team_id').eq('user_id', userId)
          const teamIds = (myTeams ?? []).map((row: any) => row.team_id).filter(Boolean)
          if (teamIds.length > 0) {
            const { data: memberships } = await db.from('user_teams').select('user_id').in('team_id', teamIds)
            memberIds = (memberships ?? []).map((row: any) => row.user_id).filter(Boolean)
          }
        }
        memberIds = Array.from(new Set(memberIds.filter((memberId) => memberId !== userId)))
        if (memberIds.length === 0) return []
        q = q.in('assignee_id', memberIds)
      }

      if (filters.status?.length) q = q.in('status', filters.status)
      if (filters.priority?.length) q = q.in('priority', filters.priority)
      q = q.order(filters.sortBy ?? 'due_date', { ascending: true, nullsFirst: false })

      const { data: tasks, error } = await q.limit(250)
      if (error || !tasks) return []
      const taskIds = (tasks as any[]).map((t) => t.id)
      if (taskIds.length === 0) return []

      return withUnread(ctx, searchTrackerTasks(await enrichTrackerTasks(db, tasks as any[], tenantId), filters.search))
    },
  }),

  /** Teams picker (assignee picker, assigned-tasks team filter). */
  /** My team (manager view): open tasks of the caller's reports with workload counts. */
  'tasks.reports': defineRead({
    args: z.object({
      indirect: z.boolean().optional(),
      person: z.string().max(200).nullable().optional(),
      status: z.array(z.string().max(40)).max(10).optional(),
      priority: z.array(z.string().max(40)).max(10).optional(),
      workflowId: z.string().max(200).nullable().optional(),
      overdue: z.boolean().optional(),
      slaBreached: z.boolean().optional(),
      /** Show completed: closed tasks too (workload counts stay open tasks). */
      includeClosed: z.boolean().optional(),
      /** Reporting-line view: someone in my subtree (or anyone with tasks.view_all) as the root. */
      root: id.nullish(),
      search: z.string().max(200).optional(),
    }).optional(),
    run: async (ctx, args) => {
      const { listReportTasks } = await import('../manager-tasks')
      return listReportTasks(ctx, {
        indirect: args?.indirect, person: args?.person ?? null, status: args?.status ?? null, priority: args?.priority ?? null,
        workflow_id: args?.workflowId ?? null, overdue: args?.overdue, sla_breached: args?.slaBreached, include_closed: args?.includeClosed,
        root_user_id: args?.root ?? null, search: args?.search ?? null,
      })
    },
  }),

  /**
   * The reporting-line view (My team / Task tracker Team members): the
   * caller's org tree with open task counts per person (own and rolled up).
   * Own subtree; another root needs tasks.view_all or to be in it.
   */
  'tasks.teamHierarchy': defineRead({
    args: z.object({ root: id.nullish(), search: z.string().max(200).optional() }).optional(),
    perm: TASK_VIEW,
    run: async (ctx, args) => (await import('../team-hierarchy')).getTeamHierarchy(ctx, { root: args?.root ?? null, search: args?.search ?? null }),
  }),

  /** People (active members) and teams a task can be assigned to (Take ownership / Assign to… / Active tasks). */
  'tasks.assignTargets': defineRead({
    args: NO_ARGS,
    perm: TASK_OR_QUEUE_VIEW,
    run: async (ctx) => {
      const [{ serviceRoleClient }] = await Promise.all([import('../_shared')])
      const db = await serviceRoleClient(ctx) as any
      const teamQuery = (columns: string) => db.from('teams').select(columns).eq('tenant_id', ctx.tenantId).order('name').limit(500)
      const [users, teamsFull, { withOrigin }] = await Promise.all([
        activeMemberUsers(db, ctx.tenantId),
        teamQuery('id, name, source, source_label, origin'),
        import('../teams'),
      ])
      const teams = teamsFull.error ? await teamQuery('id, name') : teamsFull
      return {
        users: ((users ?? []) as any[]).map((u) => ({ id: String(u.id), name: String(u.display_name || u.email || 'Someone'), email: u.email ?? null }))
          .sort((a, b) => a.name.localeCompare(b.name)),
        teams: ((teams.data ?? []) as any[]).map((t) => {
          const team = withOrigin(t)
          return { id: String(t.id), name: String(t.name ?? 'Team'), origin: team.origin, origin_label: team.origin_label }
        }),
      }
    },
  }),

  /** Task screen: may the signed-in user action this task (assignee, on behalf, or not)? */
  'tasks.actAccess': defineRead({
    args: z.object({ taskId: id }),
    run: async (ctx, { taskId }) => {
      if (!ctx.actorId) return null
      // The task's own workspace (the unified view opens any of the user's tenants).
      const { data: visible } = await (getDb(ctx) as any).from('tasks').select('tenant_id').eq('id', taskId).maybeSingle()
      if (!visible) return null
      const [{ serviceRoleClient }, { describeTaskAccess }] = await Promise.all([import('../_shared'), import('@/lib/task-authz')])
      const db = await serviceRoleClient(ctx)
      return describeTaskAccess(db, { tenantId: String(visible.tenant_id), taskId, actorId: ctx.actorId, permissions: ctx.permissions })
    },
  }),

  /**
   * Quick actions on the task lists (lib/tasks/quick-actions.ts): which
   * actions the signed-in user may take on this task from the list —
   * outcomes or "Open form", hold / resume, redirect, invite, escalate —
   * mirroring the server rules. Null when the task isn't visible.
   */
  'tasks.quickActions': defineRead({
    args: z.object({ taskId: id }),
    perm: TASK_VIEW,
    run: async (ctx, { taskId }) => {
      if (!ctx.actorId) return null
      const actorId = ctx.actorId
      const { data: task } = await (getDb(ctx) as any).from('tasks')
        .select('id, tenant_id, title, status, assignee_id, assigned_team_id, assignment_mode, acceptance_status, allow_reassign, allow_escalate, available_outcomes, is_workflow_task, event_id, workflow_run_id, metadata')
        .eq('id', taskId).is('deleted_at', null).maybeSingle()
      if (!task) return null
      const tenantId = String(task.tenant_id)
      const [{ serviceRoleClient }, { describeTaskAccess }, { taskQuickActions }] = await Promise.all([
        import('../_shared'), import('@/lib/task-authz'), import('@/lib/tasks/quick-actions'),
      ])
      const db = await serviceRoleClient(ctx) as any
      const has = (key: string) => ctx.permissions === null || ctx.permissions.has(key)
      const [access, assigneesResult, membershipResult] = await Promise.all([
        describeTaskAccess(db, { tenantId, taskId, actorId, permissions: ctx.permissions }),
        // My row and how many people are on it (a task given to everyone has thousands).
        Promise.all([
          db.from('task_assignees').select('user_id, acceptance_status').eq('tenant_id', tenantId).eq('task_id', taskId).eq('user_id', actorId).limit(1),
          db.from('task_assignees').select('user_id').eq('tenant_id', tenantId).eq('task_id', taskId).limit(2),
          db.from('task_assignees').select('id', { count: 'exact', head: true }).eq('tenant_id', tenantId).eq('task_id', taskId),
        ]).then(([mineRows, someRows, counted]: any[]) => ({ data: [...(mineRows.data ?? []), ...(someRows.data ?? [])], total: counted.count ?? 0 })),
        db.from('user_memberships').select('manager_user_id').eq('tenant_id', tenantId).eq('user_id', actorId).eq('is_active', true).maybeSingle(),
      ])
      const assignees = (assigneesResult.data ?? []) as Array<{ user_id: string; acceptance_status: string | null }>
      const mine = assignees.find((row) => String(row.user_id) === actorId) ?? null
      const participants = new Set([...(task.assignee_id ? [String(task.assignee_id)] : []), ...assignees.map((row) => String(row.user_id))])
      const participantCount = Math.max(participants.size, (assigneesResult as any).total + (task.assignee_id && !assignees.some((r) => String(r.user_id) === String(task.assignee_id)) ? 1 : 0))
      const managerId = membershipResult.data?.manager_user_id ? String(membershipResult.data.manager_user_id) : null
      let manager: { id: string; name: string } | null = null
      if (managerId) {
        const { data: person } = await db.from('users').select('id, display_name, email').eq('id', managerId).maybeSingle()
        if (person) manager = { id: String(person.id), name: String(person.display_name || person.email || 'Your manager') }
      }
      return taskQuickActions(task, {
        actorId,
        canComplete: has('tasks.complete'),
        canViewRuns: has('workflows.view_runs'),
        mode: access?.mode ?? null,
        collaborator: mine ? { acceptance_status: mine.acceptance_status ?? null } : null,
        participantCount,
        manager,
      })
    },
  }),

  /**
   * The task lists' detail panel (Task tracker, My team, My tasks, Home):
   * summary, effort, subtasks, latest comment, attachments count, links and
   * what the person may change (lib/services/task-panel.ts). Read when a row
   * opens; null unless the person can reach the task.
   */
  'tasks.panel': defineRead({
    args: z.object({ taskId: id }),
    perm: TASK_VIEW,
    run: async (ctx, { taskId }) => (await import('../task-panel')).getTaskPanel(ctx, taskId),
  }),

  /** The signed-in user's own task queue rules (version 2; older shapes migrated) and time zone. */
  'tasks.myQueueRules': defineRead({
    args: NO_ARGS,
    run: async (ctx) => {
      if (!ctx.actorId) return null
      const { data } = await (getDb(ctx) as any).from('users').select('preferences, timezone').eq('id', ctx.actorId).maybeSingle()
      const { resolveQueueRules } = await import('@/lib/tasks/queue-rules')
      const prefs = (data?.preferences ?? null) as Record<string, unknown> | null
      return {
        rules: resolveQueueRules(prefs),
        /** Saved rules (else the legacy threshold, shown as rules). */
        saved: Boolean(prefs && prefs.queue_rules),
        timeZone: (data?.timezone ?? null) as string | null,
      }
    },
  }),

  /** Picker options for the queue rules editor: workflows, forms, people, teams, org units, projects (what RLS shows). */
  'tasks.queueRuleOptions': defineRead({
    args: NO_ARGS,
    run: async (ctx) => {
      const db = getDb(ctx) as any
      const pick = async (table: string, label = 'name') => {
        try {
          const { data } = await db.from(table).select(`id, ${label}`).order(label).limit(1000)
          return ((data ?? []) as any[]).map((r) => ({ id: String(r.id), label: String(r[label] ?? r.id) }))
        } catch { return [] as Array<{ id: string; label: string }> }
      }
      // Workflow / form names are build-area data: people without workflows.view /
      // forms.view only get the workflows behind tasks they were given (and no forms).
      const myWorkflows = async () => {
        if (hasPerm(ctx, 'workflows.view')) return pick('workflows')
        if (!ctx.actorId) return [] as Array<{ id: string; label: string }>
        const { data: mine } = await db.from('tasks').select('workflow_id').eq('assignee_id', ctx.actorId).not('workflow_id', 'is', null).limit(1000)
        const ids = [...new Set(((mine ?? []) as any[]).map((r) => String(r.workflow_id)))]
        if (!ids.length) return [] as Array<{ id: string; label: string }>
        const { data } = await db.from('workflows').select('id, name').in('id', ids).order('name')
        return ((data ?? []) as any[]).map((r) => ({ id: String(r.id), label: String(r.name ?? r.id) }))
      }
      const [workflows, forms, teams, units, projects, users] = await Promise.all([
        myWorkflows(), hasPerm(ctx, 'forms.view') ? pick('forms') : Promise.resolve([] as Array<{ id: string; label: string }>),
        pick('teams'), pick('org_units'), pick('projects'),
        db.from('users').select('id, display_name, email').order('display_name').limit(2000).then((r: any) => r.data ?? [], () => []),
      ])
      return {
        workflows, forms, teams, units, projects,
        people: (users as any[]).map((u) => ({ id: String(u.id), label: String(u.display_name || u.email || u.id) })),
      }
    },
  }),

  /**
   * "Test a task" in the queue rules editor: the decision the given (draft)
   * rules make for a sample task assigned to the signed-in user, and which
   * rule made it — with the real org context (manager chain, reports, the
   * sample assigner's teams / units / projects) in the current workspace.
   */
  'tasks.queueRulesPreview': defineRead({
    args: z.object({
      rules: z.unknown(),
      facts: z.object({
        priority: z.enum(['critical', 'high', 'medium', 'low', 'none']).optional(),
        source: z.enum(['workflow', 'manual']).optional(),
        origins: z.array(z.string().max(40)).max(20).optional(),
        workflow_id: id.nullable().optional(),
        form_id: id.nullable().optional(),
        assigned_by_user_id: id.nullable().optional(),
        assignment: z.enum(['individual', 'team', 'aad_group', 'collaborative']).optional(),
        assigned_team_id: id.nullable().optional(),
        due_date: z.string().max(40).nullable().optional(),
        title: z.string().max(500).optional(),
        description: z.string().max(5000).optional(),
        has_attachments: z.boolean().optional(),
        is_subtask: z.boolean().optional(),
        tags: z.array(z.string().max(100)).max(50).optional(),
        now: z.string().max(40).optional(),
      }).strict(),
    }),
    run: async (ctx, { rules, facts }) => {
      if (!ctx.actorId) return null
      const actorId = ctx.actorId
      const { parseQueueRules, explainQueueRules, queueRulesOrgNeeds } = await import('@/lib/tasks/queue-rules')
      const parsed = parseQueueRules(rules)
      if (!parsed.ok) return { ok: false as const, error: parsed.error }
      const tenantId = listTenantId(ctx)
      const needs = queueRulesOrgNeeds(parsed.value)
      let org = null
      if (needs.reporting || needs.teams || needs.units || needs.projects) {
        const [{ serviceRoleClient }, { loadQueueOrgContexts }] = await Promise.all([import('../_shared'), import('@/lib/tasks/queue-rules-server')])
        const db = await serviceRoleClient(ctx)
        org = (await loadQueueOrgContexts(db, { tenantId, assignerId: facts.assigned_by_user_id ?? null, assigneeIds: [actorId], needs }))?.get(actorId) ?? null
      }
      const { data: me } = await (getDb(ctx) as any).from('users').select('timezone').eq('id', actorId).maybeSingle()
      const nowMs = facts.now ? Date.parse(facts.now) : NaN
      const result = explainQueueRules(parsed.value, {
        ...facts,
        source: facts.source ?? (facts.origins?.includes('workflow') ? 'workflow' : 'manual'),
        assigned_by_user_id: facts.assigned_by_user_id ?? null,
        now: Number.isFinite(nowMs) ? nowMs : undefined,
      }, { assigneeId: actorId, org, timeZone: me?.timezone ?? null })
      return { ok: true as const, decision: result.decision, ruleIndex: result.ruleIndex, ruleName: result.rule?.name ?? null }
    },
  }),

  /** Is the signed-in user a manager here (has a direct report)? Shows "My team". */
  'tasks.isManager': defineRead({
    args: NO_ARGS,
    run: async (ctx) => {
      const { isManager } = await import('../manager-tasks')
      return isManager(ctx)
    },
  }),

  /** Every team of the workspace by name, with where it comes from (people fields, pickers without search). */
  'tasks.teams': defineRead({
    args: NO_ARGS,
    run: async (ctx) => {
      const { withOrigin } = await import('../teams')
      const db = getDb(ctx) as any
      let { data, error } = await db.from('teams').select('id, name, source, source_label, origin').order('name')
      if (error) ({ data } = await db.from('teams').select('id, name').order('name'))
      return ((data ?? []) as any[]).map((t) => {
        const team = withOrigin(t)
        return { id: String(team.id), name: String(team.name), origin: team.origin, origin_label: team.origin_label }
      }) as Array<{ id: string; name: string; origin: import('@/lib/teams/origin').TeamOrigin; origin_label: string }>
    },
  }),

  /**
   * Assignee pickers' type-ahead (lib/services/assignee-search.ts): people
   * (active members) and teams of the workspace matching `q`, each team with
   * its origin badge and member count. `origin` narrows teams to one origin.
   */
  'tasks.assigneeSearch': defineRead({
    args: z.object({
      q: z.string().max(200).optional(),
      kinds: z.array(z.enum(['person', 'team'])).max(2).optional(),
      origin: z.string().max(40).nullish(),
      limit: z.number().int().min(1).max(50).optional(),
    }).optional(),
    run: async (ctx, args) => (await import('../assignee-search')).searchAssignees(ctx, args ?? {}),
  }),

  /**
   * The task Reassign dialog's type-ahead (lib/services/task-reassign-targets.ts):
   * as tasks.assigneeSearch with "View members"; without it only the person,
   * their teams, the people on this task and their reports.
   */
  'tasks.reassignSearch': defineRead({
    args: z.object({
      taskId: id,
      q: z.string().max(200).optional(),
      kinds: z.array(z.enum(['person', 'team'])).max(2).optional(),
      origin: z.string().max(40).nullish(),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    perm: 'tasks.complete',
    run: async (ctx, { taskId, ...input }) => (await import('../task-reassign-targets')).searchTaskReassignTargets(ctx, taskId, input),
  }),

  /** The team origins present in the workspace, with counts (the pickers' filter chips). */
  'tasks.teamOrigins': defineRead({
    args: NO_ARGS,
    run: async (ctx) => (await import('../assignee-search')).teamOriginCounts(ctx),
  }),

  /** A team's first members and member count (picker hover / expand). */
  'tasks.teamPreview': defineRead({
    args: z.object({ teamId: id, limit: z.number().int().min(1).max(20).optional() }),
    run: async (ctx, { teamId, limit }) => (await import('../assignee-search')).teamMemberPreview(ctx, teamId, limit ?? 5),
  }),

  /** A team's members as users (assignee picker). */
  'tasks.teamMembers': defineRead({
    args: z.object({ teamId: id }),
    run: async (ctx, { teamId }) => {
      const { data } = await (getDb(ctx) as any)
        .from('user_teams')
        .select('user_id, user:users(id, display_name, email, avatar_url)')
        .eq('team_id', teamId)
      return ((data ?? []) as any[]).map((d) => d.user).filter(Boolean) as any[]
    },
  }),

  /** Users picker for redirecting a task. */
  'tasks.redirectUsers': defineRead({
    args: NO_ARGS,
    run: async (ctx) => {
      const { data } = await (getDb(ctx) as any).from('users').select('id, display_name, email').order('display_name')
      return (data ?? []) as Array<{ id: string; display_name: string | null; email: string | null }>
    },
  }),

  /** The signed-in user's name and avatar (optimistic timeline comment). */
  'tasks.myProfile': defineRead({
    args: NO_ARGS,
    run: async (ctx) => {
      if (!ctx.actorId) return null
      const { data } = await (getDb(ctx) as any).from('users').select('display_name, avatar_url').eq('id', ctx.actorId).maybeSingle()
      return data as { display_name: string | null; avatar_url: string | null } | null
    },
  }),

  /** The Task completed screen's workspace settings (any member; `taskId`: that task's workspace). */
  'tasks.completionSettings': defineRead({
    args: z.object({ taskId: id.optional() }).optional(),
    run: async (ctx, args) => {
      const svc = await import('../task-completion-screen')
      return svc.getTaskCompletionSettings(args?.taskId ? await svc.contextForTask(ctx, args.taskId) : ctx)
    },
  }),

  /** The Task completed screen after actioning a task: settings, what happens next, the next task (polled while processing). */
  'tasks.completedScreen': defineRead({
    args: z.object({ taskId: id }),
    perm: TASK_VIEW,
    run: async (ctx, { taskId }) => {
      const svc = await import('../task-completion-screen')
      return svc.getTaskCompletedScreen(await svc.contextForTask(ctx, taskId), taskId)
    },
  }),
} satisfies Record<string, UiRead<any, any>>
