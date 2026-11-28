import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveExpression } from "@/lib/expression-resolver";
import { writeLifecycleEvent } from "@/lib/lifecycle-events";
import { mergeTaskFieldValuesChecked } from "@/lib/forms/task-values";
import { normalizeTaskFields } from "@/lib/task-field-schema";
import { evaluateTaskRules, hasTaskRules, legacyTaskRules, tallyFromResponses, type RuleEvaluation } from "@/lib/tasks/task-rules";
import { evaluateWithContext, loadTaskRuleContext, openNextStage, ruleResponseCheck } from "@/lib/tasks/task-rules-runtime";
import { decideAcceptanceForAssignees } from "@/lib/tasks/queue-rules-server";
import { queueFactsFromTask } from "@/lib/tasks/queue-rules";

/**
 * Multi-assignee task completion — the single implementation used by every
 * completion path (server action, v1 API, agent tool). Previously the rules
 * lived only in the server action, so a task requiring 3-of-5 consensus
 * completed on the FIRST response when actioned via the API or an agent.
 */

export type CompletionRule =
  | "first_response"
  | "all_complete"
  | "consensus"
  | "unanimous"
  | "custom";

export interface CompletionEvaluation {
  isComplete: boolean;
  winningOutcome: string;
  responseCount: number;
  assigneeCount: number;
  outcomeCounts: Record<string, number>;
  unanimousFailed: boolean;
}

/** task_responses rows per page when a response is evaluated without the tally function (before 20270203140000). */
export const RESPONSES_PAGE = 1000

/** Evaluates an old custom rule's expressions (custom_rule_expression / custom_rule_outcome). */
export function ruleExpression(expression: string, variables: Record<string, unknown>): unknown {
  return resolveExpression(expression, { variables: variables as Record<string, any> })
}

/**
 * Old-style evaluation (completion_rule + a response list + a head count),
 * kept for callers and tests: the rule is mapped onto task rules
 * (legacyTaskRules) and decided by the one evaluator (evaluateTaskRules).
 */
export function evaluateCompletionRule(opts: {
  rule: CompletionRule | string;
  responses: Array<{ user_id: string; outcome: string }>;
  assigneeCount: number;
  latestOutcome: string;
  meta: Record<string, any>;
}): CompletionEvaluation {
  const { rule, responses, assigneeCount, latestOutcome, meta } = opts;
  const rules = legacyTaskRules({ ...meta, completion_rule: rule }, assigneeCount);
  // Ties: the order outcomes were first chosen in (the old stable sort).
  const outcomes: string[] = [];
  for (const r of responses) if (!outcomes.includes(r.outcome)) outcomes.push(r.outcome);
  const evaluation = evaluateTaskRules({
    rules,
    tally: tallyFromResponses(responses, assigneeCount),
    outcomes,
    latestOutcome,
    expression: ruleExpression,
  });
  const isComplete = evaluation.status === "decided";
  return {
    isComplete,
    winningOutcome: isComplete ? evaluation.outcome ?? latestOutcome : latestOutcome,
    responseCount: responses.length,
    assigneeCount,
    outcomeCounts: evaluation.counts.outcome_counts,
    unanimousFailed: isComplete && evaluation.marks === "unanimous_failed",
  };
}

export interface ResumePayload {
  outcome: string;
  outcome_notes: string;
  /** Who submitted it: the assignee, or the manager acting on their behalf. */
  actioned_by: string | null;
  actioned_by_name: string;
  /** Who completed the task (as actioned_by; "" for automation) and when (ISO 8601, server time). */
  completed_by: string;
  completed_by_name: string;
  completed_by_email: string;
  completed_at: string;
  /** The assignee a manager acted for (empty when the assignee acted). */
  actioned_on_behalf_of: string;
  actioned_on_behalf_of_name: string;
  /** The manager's on-behalf note (empty otherwise). */
  on_behalf_note: string;
  user_task_id: string;
  response_count: number;
  outcome_counts: Record<string, number>;
  /** The task's field values (metadata.template_values) — `{{task_data.<key>}}` after the node. */
  task_data: Record<string, unknown>;
  /**
   * Files attached on the task's Attachments tab before it completed
   * (lib/task-attachments.ts) — `{{attachments}}` after the node, a list a
   * Loop can walk and file steps can read.
   */
  attachments: import("@/lib/task-attachments").TaskAttachment[];
  /**
   * Every response to the task (multi-assignee / team tasks): who, which
   * outcome, their comment and when — `{{responses}}`, a list a Loop can
   * walk. The form values are shared by the task (the last responder's
   * values are `task_data`); there are no per-responder values.
   */
  responses: Array<{ user_id: string; outcome: string; outcome_notes: string; responded_at: string | null }>;
  /** Which condition of the task rules decided it, the counts and the summary line — `{{rule_decision.condition}}`. */
  rule_decision?: RuleDecisionRecord;
}

/** The task was completed or cancelled by someone else between this request loading it and writing its completion. */
export class TaskAlreadyClosedError extends Error {
  constructor() {
    super("This task is already closed");
    this.name = "TaskAlreadyClosedError";
  }
}

export type RecordTaskResponseResult =
  | { status: "invalid"; errors: Record<string, string> }
  | {
      status: "waiting";
      responses: number;
      needed: number;
      /** The rule's state in plain words, who it waits on, and whether this response counted. */
      rule?: { summary: string; waiting_on: string[]; counted: boolean; note: string | null };
    }
  | {
      status: "completed";
      outcome: string;
      responses: number;
      resume: ResumePayload;
    };

/**
 * Record one responder's outcome and evaluate the task's completion rule.
 * Caller is responsible for auth + loading the task (tenant-checked).
 * On completion this updates the task and returns the
 * FULL resume payload — every path resumes the workflow with identical
 * variables ({{response_count}} etc. used to exist only on the UI path).
 *
 * `values` are the User Task field values: validated against
 * `metadata.fields` (nothing is recorded when they are invalid) and merged
 * into `metadata.template_values`. On multi-assignee tasks the last
 * responder's values win — there are no per-responder values.
 */
export async function recordTaskResponse(params: {
  supabase: SupabaseClient;
  task: Record<string, any>;
  userId: string | null;
  outcome: string;
  outcomeNotes?: string | null;
  values?: Record<string, unknown> | null;
  source: "ui" | "api" | "agent";
  /** The form button pressed (task forms with a button bar). */
  buttonId?: string | null;
  /**
   * Acting on behalf of the assignee (lib/task-authz.ts): `userId` is then
   * the assignee (their response is the one counted) and `actorId` the
   * manager / break-glass holder who submitted it.
   */
  onBehalf?: { actorId: string; note: string | null; actedAs: "on_behalf" | "break_glass"; basis?: string | null } | null;
  /** How the caller was authorised (lifecycle metadata), e.g. 'credential'. */
  actedAs?: string | null;
}): Promise<RecordTaskResponseResult> {
  const { supabase, task, userId, outcome, outcomeNotes, values, source } =
    params;
  const onBehalf = params.onBehalf ?? null;
  // The person who clicked (audit actor); userId is whose response it is.
  const actorId = onBehalf ? onBehalf.actorId : userId;
  const behalfMeta = onBehalf
    ? { on_behalf_of: userId, on_behalf_note: onBehalf.note, acted_as: onBehalf.actedAs, ...(onBehalf.basis ? { on_behalf_basis: onBehalf.basis } : {}) }
    : params.actedAs ? { acted_as: params.actedAs } : {};
  const taskId = String(task.id);
  const tenantId = String(task.tenant_id);
  const now = new Date().toISOString();
  const taskMeta = (task.metadata ?? {}) as Record<string, any>;
  const completionRule = taskMeta.completion_rule ?? "first_response";

  // Before-submit rules aimed at a bar button apply to that button only (lib/forms/form-rules.ts):
  // the pressed button, else the bar's submitting buttons that complete with this outcome.
  const { submissionButtonIds } = await import("@/lib/forms/buttons");
  const buttonIds = submissionButtonIds(taskMeta.form_buttons, { buttonId: params.buttonId ?? null, outcome, outcomes: (task.available_outcomes ?? []) as string[] });
  // Choices a form rule filled with options (lib/forms/data-actions.ts): checked against what the rule served for this task.
  const ruleCtx = { supabase, db: supabase, tenantId, actorId: null, permissions: null, authKind: "job", source: "job" } as unknown as import("@/lib/services/context").ServiceContext;
  const { errors, templateValues } = await mergeTaskFieldValuesChecked(supabase, tenantId, taskMeta, values, { taskId, task, actorId: userId, buttonIds, ruleTarget: { task_id: taskId }, ruleCtx });
  if (Object.keys(errors).length > 0) return { status: "invalid", errors };
  const meta = {
    ...taskMeta,
    template_values: templateValues,
  };
  // Attachments the values now hold belong to the task (no longer pending).
  const bindTaskFiles = async () => {
    const { attachmentIdsIn, bindFormFiles } = await import("@/lib/services/form-files");
    const ids = attachmentIdsIn(normalizeTaskFields(taskMeta.fields), templateValues);
    if (!ids.length) return;
    const { createServiceClient } = await import("@/lib/cron-auth");
    await bindFormFiles(createServiceClient() as any, tenantId, ids, { taskId });
  };

  // Task rules (lib/tasks/task-rules.ts): may this person respond, and does it count?
  // Refusals (changes off, separation of duties) throw before anything is recorded.
  const explicitRules = hasTaskRules(taskMeta);
  const check = explicitRules && userId ? await ruleResponseCheck(supabase, task, userId) : null;

  // Record this response. Userless API keys can't vote per-user — treat as
  // first_response-style completion under the synthetic (null) responder.
  if (userId) {
    await (supabase as any).from("task_responses").upsert(
      {
        task_id: taskId,
        tenant_id: tenantId,
        user_id: userId,
        outcome: outcome || "completed",
        outcome_notes: outcomeNotes || null,
        responded_at: now,
        actioned_by: actorId,
      },
      { onConflict: "task_id,user_id" },
    );
  }

  await writeLifecycleEvent({
    supabase,
    tenantId,
    taskId,
    eventType: "task_response",
    actorId,
    metadata: {
      outcome,
      outcome_notes: outcomeNotes ?? null,
      completion_rule: completionRule,
      via: source,
      ...(check?.previousOutcome && check.previousOutcome !== outcome ? { previous_outcome: check.previousOutcome } : {}),
      ...(check && !check.counts ? { counted: false, rule_note: check.note } : {}),
      ...behalfMeta,
    },
  });

  // The rule's tally in one statement (task_rule_tally); before that
  // migration, every response in keyset pages as before.
  const taskRules = await loadTaskRuleContext(supabase, task);
  if (!userId && !taskRules.tally.buckets.some((b) => b.outcome) && !Object.keys(taskRules.tally.uncounted ?? {}).length) {
    // Synthetic single response so the evaluation has something to count.
    const pending = taskRules.tally.buckets.find((b) => !b.outcome && !b.excluded && b.groups.length === 0);
    if (pending) { pending.count -= 1; pending.weight -= 1; }
    taskRules.tally.buckets.push({ groups: [], stage: taskRules.stage, outcome: outcome || "completed", active: true, excluded: false, count: 1, weight: 1 });
  }
  const evaluation = evaluateWithContext(taskRules, task, { latestOutcome: outcome, expression: ruleExpression });
  const responseCount = evaluation.counts.responses;
  const outcomeCounts = evaluation.counts.outcome_counts;

  if (evaluation.marks === "unanimous_failed") {
    await writeLifecycleEvent({
      supabase,
      tenantId,
      taskId,
      eventType: "task_unanimous_failed",
      actorId,
      metadata: {
        outcome_counts: outcomeCounts,
        winning_outcome: evaluation.outcome,
      },
    });
  }

  if (evaluation.status !== "decided") {
    // A stage passed: the next stage's people get the task (once, guarded by the state row).
    if (evaluation.status === "advance" && evaluation.advance_to !== undefined) {
      const added = await openNextStage(supabase, task, evaluation.advance_to - 1, (ids) =>
        decideAcceptanceForAssignees(supabase, { tenantId, assigneeIds: ids, facts: { ...queueFactsFromTask(task as any, { assignedBy: null, origins: ["workflow"] }), assignment: "collaborative" } }),
      );
      if (added) {
        await writeLifecycleEvent({
          supabase, tenantId, taskId, eventType: "task_rule_stage", actorId,
          metadata: { stage: evaluation.advance_to, passed: evaluation.decided_by?.label ?? null, added: added.length, summary: evaluation.summary },
        });
      }
    }
    const firstImpossible = evaluation.status === "impossible" && !taskMeta.rule_impossible_at;
    if (firstImpossible) {
      await writeLifecycleEvent({
        supabase, tenantId, taskId, eventType: "task_rule_impossible", actorId,
        metadata: { reason: evaluation.reason ?? null, summary: evaluation.summary },
      });
    }
    // Only while the task is open: never overwrite a decision made meanwhile.
    await (supabase as any)
      .from("tasks")
      .update({
        metadata: {
          ...meta,
          response_count: responseCount,
          outcome_counts: outcomeCounts,
          rule_summary: evaluation.summary,
          ...(firstImpossible ? { rule_impossible_at: now } : {}),
        },
      })
      .eq("id", taskId)
      .eq("tenant_id", tenantId)
      .not("status", "in", "(completed,cancelled)");
    await bindTaskFiles();
    return {
      status: "waiting",
      responses: responseCount,
      needed: evaluation.counts.eligible,
      rule: { summary: evaluation.summary, waiting_on: evaluation.waiting_on, counted: check ? check.counts : true, note: check?.note ?? null },
    };
  }
  const winningOutcome = evaluation.outcome ?? outcome;
  const ruleDecision = ruleDecisionRecord(evaluation, winningOutcome, now);

  // Only while the task is still open: the request loaded it open, but
  // another responder (or a cancel) may have closed it since. Without this
  // both "completed" it — the later write replaced the outcome on the task
  // while the workflow resumed with the earlier one.
  const { data: closedNow, error: completeError } = await (supabase as any)
    .from("tasks")
    .update({
      status: "completed",
      outcome: winningOutcome,
      outcome_notes: outcomeNotes || null,
      actioned_by: actorId,
      actioned_on_behalf_of: onBehalf ? userId : null,
      actioned_at: now,
      completed_at: now,
      acceptance_status: "accepted",
      metadata: {
        ...meta,
        response_count: responseCount,
        outcome_counts: outcomeCounts,
        completion_rule: completionRule,
        rule_summary: evaluation.summary,
        rule_decision: ruleDecision,
      },
    })
    .eq("id", taskId)
    .eq("tenant_id", tenantId)
    .not("status", "in", "(completed,cancelled)")
    .select("id");
  if (completeError) throw new Error(`Could not complete the task: ${completeError.message}`);
  if (!closedNow?.length) throw new TaskAlreadyClosedError();
  await bindTaskFiles();
  await recordRuleDecision(supabase, { tenantId, taskId, actorId, explicit: explicitRules, eligible: evaluation.counts.eligible, decision: ruleDecision });

  // A task form linked to a reusable form: a form submission (and the
  // "Form submitted" trigger), whichever surface completed it.
  if ((taskMeta.form_ref as Record<string, unknown> | undefined)?.form_id) {
    const [{ recordTaskFormSubmission }, { createServiceClient }] = await Promise.all([
      import("@/lib/services/form-submissions"),
      import("@/lib/cron-auth"),
    ]);
    await recordTaskFormSubmission(createServiceClient() as any, {
      tenantId,
      task: { ...task, metadata: meta },
      userId,
      outcome: winningOutcome,
      values: templateValues,
      buttonId: params.buttonId ?? null,
    });
  }

  const profileOf = async (id: string | null) => {
    if (!id) return null;
    const { data: profile } = await (supabase as any)
      .from("users")
      .select("display_name, email")
      .eq("id", id)
      .maybeSingle();
    return (profile ?? null) as { display_name?: string | null; email?: string | null } | null;
  };
  const nameOf = async (id: string | null, fallback: string) => {
    if (!id) return fallback;
    const profile = await profileOf(id);
    return profile?.display_name ?? profile?.email ?? "Unknown";
  };
  const actorProfile = await profileOf(actorId);
  const actionedByName = actorId ? (actorProfile?.display_name ?? actorProfile?.email ?? "Unknown") : "Automation";
  const onBehalfOfName = onBehalf ? await nameOf(userId, "") : "";
  // The Attachments tab's files flow downstream with the outcome.
  let attachments: ResumePayload["attachments"] = [];
  try {
    const [{ listTaskAttachmentsForWorkflow }, { createServiceClient }] = await Promise.all([
      import("@/lib/services/task-attachments"),
      import("@/lib/cron-auth"),
    ]);
    attachments = await listTaskAttachmentsForWorkflow(createServiceClient() as any, tenantId, taskId);
  } catch {
    attachments = [];
  }

  return {
    status: "completed",
    outcome: winningOutcome,
    responses: responseCount,
    resume: {
      outcome: winningOutcome,
      outcome_notes: outcomeNotes || "",
      actioned_by: actorId,
      actioned_by_name: actionedByName,
      // Who completed the task and when (server-set; the clicker, as actioned_by).
      completed_by: actorId ?? "",
      completed_by_name: actionedByName,
      completed_by_email: actorProfile?.email ?? "",
      completed_at: now,
      actioned_on_behalf_of: onBehalf ? (userId ?? "") : "",
      actioned_on_behalf_of_name: onBehalfOfName,
      on_behalf_note: onBehalf?.note ?? "",
      user_task_id: taskId,
      response_count: responseCount,
      outcome_counts: outcomeCounts,
      task_data: templateValues,
      attachments,
      responses: await firstResponses(supabase, taskId),
      rule_decision: ruleDecision,
    },
  };
}

/** The first 200 responses (in the order given) for {{responses}} — one bounded read. */
export async function firstResponses(supabase: SupabaseClient, taskId: string): Promise<ResumePayload["responses"]> {
  const { data } = await (supabase as any)
    .from("task_responses")
    .select("user_id, outcome, outcome_notes, responded_at")
    .eq("task_id", taskId)
    .order("responded_at", { ascending: true })
    .limit(200);
  return ((data ?? []) as any[]).map((r) => ({ user_id: String(r.user_id), outcome: String(r.outcome ?? ""), outcome_notes: String(r.outcome_notes ?? ""), responded_at: r.responded_at ?? null }));
}

/** What decided a task (task metadata, the state row, the timeline, {{rule_decision}}). */
export interface RuleDecisionRecord {
  outcome: string;
  kind: string;
  condition: string;
  condition_id: string;
  summary: string;
  counts: RuleEvaluation["counts"];
  progress: RuleEvaluation["progress"];
  decided_at: string;
}

export function ruleDecisionRecord(evaluation: RuleEvaluation, outcome: string, at: string): RuleDecisionRecord {
  return {
    outcome,
    kind: evaluation.decided_by?.kind ?? "decision",
    condition: evaluation.decided_by?.label ?? "",
    condition_id: evaluation.decided_by?.id ?? "",
    summary: evaluation.summary,
    counts: evaluation.counts,
    progress: evaluation.progress.slice(0, 50),
    decided_at: at,
  };
}

/**
 * After the winning close: the decision on the state row (rules tasks) and
 * in the timeline (task_rule_decided — which condition decided it). Single
 * person tasks with an old first_response rule get no extra event.
 */
export async function recordRuleDecision(supabase: SupabaseClient, input: { tenantId: string; taskId: string; actorId: string | null; explicit: boolean; eligible: number; decision: RuleDecisionRecord; via?: string }) {
  if (input.explicit) {
    await (supabase as any).from("task_rule_state")
      .update({ decided_at: input.decision.decided_at, decision: input.decision, updated_at: input.decision.decided_at })
      .eq("task_id", input.taskId).is("decided_at", null)
      .then(() => undefined, () => undefined);
  }
  if (!input.explicit && input.eligible <= 1) return;
  await writeLifecycleEvent({
    supabase, tenantId: input.tenantId, taskId: input.taskId, eventType: "task_rule_decided", actorId: input.actorId,
    metadata: { outcome: input.decision.outcome, kind: input.decision.kind, condition: input.decision.condition, summary: input.decision.summary, counts: input.decision.counts, ...(input.via ? { via: input.via } : {}) },
  });
}
