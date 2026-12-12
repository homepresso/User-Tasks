import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClient } from '@/lib/cron-auth'
import { keysetPages } from './keyset-pages'
import { acceptanceForAssignee } from '@/lib/tasks/queue-rules-server'
import { QUEUE_TASK_COLUMNS, queueFactsFromTask } from '@/lib/tasks/queue-rules'
import { processTaskRuleChecks } from '@/lib/tasks/task-rules-sweep'
import { workspaceManagerOf } from '@/lib/reporting-lines'
import { blockedFromTask, recordDelegatedAssignments, routeAssignee, runStarterOf, type DelegationMove } from '@/lib/tasks/delegation-server'

/**
 * Process task escalations.
 * Finds overdue tasks with escalation config and reassigns/notifies.
 */
export async function processTaskEscalations(options: { supabase?: SupabaseClient } = {}) {
  const supabase = options.supabase ?? createServiceClient()

  const now = new Date()

  // Unescalated escalation configs, all of them, in id keyset pages (one
  // unpaged select was cut at the data API's 1,000 rows, in no order: due
  // escalations past the cut never ran).
  const pages = keysetPages<any>(() => supabase
    .from("task_escalations")
    .select(`*, task:tasks(id, assignee_id, tenant_id, status, acceptance_status, allow_delegate, workflow_run_id, ${QUEUE_TASK_COLUMNS})`)
    .eq("is_escalated", false))

  let escalated = 0
  let skipped = 0
  let total = 0

  for await (const escalations of pages) {
  total += escalations.length
  for (const esc of escalations) {
    const task = esc.task as any
    if (!task || !task.due_date) { skipped++; continue }

    // Skip completed/cancelled tasks
    if (task.status === "completed" || task.status === "cancelled") {
      await supabase.from("task_escalations").update({ is_escalated: true, escalated_at: now.toISOString() }).eq("id", esc.id)
      skipped++
      continue
    }

    // Calculate escalation time = due_date + escalate_after_minutes
    const dueDate = new Date(task.due_date)
    const escalateTime = new Date(dueDate.getTime() + esc.escalate_after_minutes * 60000)

    if (now >= escalateTime) {
      // Time to escalate
      let escalateToUserId: string | null = null
      let escalateToTeamId: string | null = null
      let escalateLabel = ""

      if (esc.escalation_type === "individual" && esc.user_id) {
        escalateToUserId = esc.user_id
        const { data: u } = await supabase.from("users").select("display_name").eq("id", esc.user_id).single()
        escalateLabel = u?.display_name ?? "a user"
      } else if (esc.escalation_type === "team" && esc.team_id) {
        escalateToTeamId = esc.team_id
        const { data: t } = await supabase.from("teams").select("name").eq("id", esc.team_id).single()
        escalateLabel = t?.name ?? "a team"
      } else if (esc.escalation_type === "manager") {
        // The assignee's manager in the task's workspace (its reporting lines,
        // not the legacy global users.manager_id), if an active member there.
        if (task.assignee_id) {
          const managerId = await workspaceManagerOf(supabase, task.tenant_id, task.assignee_id)
          if (managerId) {
            escalateToUserId = managerId
            const { data: mgr } = await supabase.from("users").select("display_name").eq("id", managerId).single()
            escalateLabel = mgr?.display_name ?? "manager"
          }
        }
      }

      // Out of office / delegation: the escalation person may have delegated their tasks.
      let delegationMove: DelegationMove | null = null
      if (escalateToUserId) {
        const routed = await routeAssignee(supabase, {
          tenantId: task.tenant_id, userId: escalateToUserId,
          facts: queueFactsFromTask(task, { assignedBy: null, origins: ["escalation"] }),
          allowDelegate: task.allow_delegate !== false, blockedIds: blockedFromTask(task, [await runStarterOf(supabase, task)]),
        })
        if (routed.move && routed.userId) {
          delegationMove = routed.move
          escalateToUserId = routed.userId
          const { data: d } = await supabase.from("users").select("display_name").eq("id", routed.userId).maybeSingle()
          escalateLabel = d?.display_name ?? escalateLabel
        }
      }

      // Update task — reassign if we have a target
      const taskUpdates: Record<string, any> = { status: "todo", acceptance_status: "pending" }
      if (escalateToUserId) {
        // The new assignee's queue rules: Queued (pending) or added (accepted).
        taskUpdates.acceptance_status = await acceptanceForAssignee(
          supabase, escalateToUserId,
          queueFactsFromTask(task, { assignedBy: null, origins: ["escalation"] }),
          undefined, { tenantId: task.tenant_id ?? null },
        )
        taskUpdates.assignee_id = escalateToUserId
        taskUpdates.assigned_team_id = null
        taskUpdates.assignment_type = "individual"
      } else if (escalateToTeamId) {
        taskUpdates.assigned_team_id = escalateToTeamId
        taskUpdates.assignee_id = null
        taskUpdates.assignment_type = "team"
      }

      await supabase.from("tasks").update(taskUpdates).eq("id", task.id)

      // Notify the new assignee
      if (escalateToUserId) {
        await supabase.from("notifications").insert({
          user_id: escalateToUserId,
          tenant_id: task.tenant_id,
          type: "task_escalated",
          title: `Escalated: ${task.title}`,
          body: `This task was overdue and has been escalated to you.`,
          task_id: task.id,
        })
      }
      if (escalateToTeamId) {
        // Notify all team members
        const { data: members } = await supabase.from("user_teams").select("user_id").eq("team_id", escalateToTeamId)
        for (const m of members ?? []) {
          await supabase.from("notifications").insert({
            user_id: m.user_id,
            tenant_id: task.tenant_id,
            type: "task_escalated",
            title: `Escalated: ${task.title}`,
            body: `This task was overdue and has been escalated to your team.`,
            task_id: task.id,
          })
        }
      }

      // Notify original assignee that it was escalated
      if (task.assignee_id && task.assignee_id !== escalateToUserId) {
        await supabase.from("notifications").insert({
          user_id: task.assignee_id,
          tenant_id: task.tenant_id,
          type: "task_escalated",
          title: `Task escalated: ${task.title}`,
          body: `This task was overdue and has been escalated to ${escalateLabel}.`,
          task_id: task.id,
        })
      }

      if (delegationMove) await recordDelegatedAssignments(supabase, { tenantId: task.tenant_id, taskId: task.id, title: task.title, moves: [delegationMove], actorId: null })

      // Record lifecycle event
      await supabase.from("lifecycle_events").insert({
        tenant_id: task.tenant_id,
        task_id: task.id,
        event_type: "task_escalated",
        metadata: {
          escalation_type: esc.escalation_type,
          escalated_to_user: escalateToUserId,
          escalated_to_team: escalateToTeamId,
          minutes_past_due: esc.escalate_after_minutes,
        },
      } as any)

      // Mark escalation as done
      await supabase.from("task_escalations").update({ is_escalated: true, escalated_at: now.toISOString() }).eq("id", esc.id)
      escalated++
    } else {
      skipped++
    }
  }

  }

  // Task rules (lib/tasks/task-rules-sweep.ts): rechecks (someone taking part
  // was deactivated, the rule was impossible at the start) and due dates
  // (fallback outcome, decide on the responses so far, escalate).
  let rules: Awaited<ReturnType<typeof processTaskRuleChecks>> | { error: string }
  try {
    rules = await processTaskRuleChecks({ supabase })
  } catch (error) {
    rules = { error: error instanceof Error ? error.message : String(error) }
  }

  return { ok: true as const, escalated, skipped, total, rules }
}
