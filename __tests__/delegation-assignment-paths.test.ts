/**
 * Out of office / delegation (F4): ONE routing function
 * (lib/tasks/delegation-server.ts routeAssignees / routeAssignee) is called
 * at every path that gives a task to a person.
 *
 * This test enumerates the files that write a task's assignee
 * (`assignee_id:` next to the tasks table) or add people to a task
 * (task_assignees inserts) and fails when one of them neither routes nor is
 * on the reviewed exemption list. A new assignment path must route — or be
 * added below with the reason it doesn't.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const ROOT = process.cwd()

/** Paths that route (each imports and calls the routing function). */
const ROUTED: Record<string, string> = {
  'lib/workflow-engine.ts': 'workflow User Task (single, everyone, task-rule seats)',
  'lib/tasks/task-rules-runtime.ts': 'task rules: the next stage opens (seats move with stands_for)',
  'lib/tasks/task-rules-sweep.ts': 'task rules: escalation at the deadline',
  'app/actions/tasks.ts': 'manual create (single, copies, collaborative)',
  'app/actions/task-queue.ts': 'redirect (one / many), escalate, invite collaborators',
  'app/api/v1/tasks/ingest/route.ts': 'REST ingest',
  'app/api/v1/tasks/[id]/action/route.ts': 'REST redirect / escalate',
  'lib/services/task-ownership.ts': 'Assign to… (manager, workflow manager, admin; not taking ownership)',
  'lib/services/manager-tasks.ts': "manager reassigns a report's task",
  'lib/jobs/escalations.ts': 'overdue escalation job',
  'lib/mcp/tools/tasks.ts': 'MCP tasks_create / tasks_update / tasks_escalate / tasks_redirect',
  'lib/agents/tools/actions.ts': 'agent redirect / escalate',
  'lib/agents/approval.ts': 'agent approval reviewer task',
  'lib/jobs/retention.ts': 'retention review tasks for admins',
  'lib/jobs/delegations.ts': 'the delegation job (moves open tasks with the same resolver)',
}

/** Files that match the scan but do not give a task to someone else (reviewed). */
const EXEMPT: Record<string, string> = {
  'lib/services/home.ts': 'claim (the person takes a team task themselves) and release (unassign)',
  'lib/services/task-actions.ts': 'claim on respond (the person themselves, in memory)',
  'lib/services/tasks.ts': "subtasks inherit the parent's assignee (already routed when the parent was assigned)",
  'lib/services/workflow-runs.ts': 'reads only (row types)',
  'lib/tasks/multi-assignee-runtime.ts': 'defines insertInBatches; the engine routes before calling it',
  'lib/assistants/tools/task-actions.ts': "the person's own acceptance on their task_assignees row",
  'lib/mcp/tools/reports.ts': 'report source permission map (no write)',
  'lib/realtime/hub.ts': 'realtime table list (no write)',
  'lib/services/workflow-task-actions.ts': 'reads assignee_id to pick the target task; reassign goes through task-ownership assignTask (routed), claim through home claimTask',
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const path = join(dir, name)
    const st = statSync(path)
    if (st.isDirectory()) walk(path, out)
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith('.d.ts') && !name.endsWith('.generated.ts') && name !== 'database.types.ts') out.push(path)
  }
  return out
}

const TASKS_TABLE = /from\(\s*['"]tasks['"]|insertWithOptionalColumns\(\s*\w+\s*,\s*['"]tasks['"]/
const ASSIGNEE_WRITE = /\bassignee_id\s*:|\.assignee_id\s*=(?!=)/
const ASSIGNEES_TABLE_WRITE = /from\(\s*['"]task_assignees['"]\s*\)\s*\.(insert|upsert)|insertInBatches\([^)]*['"]task_assignees['"]|['"]task_assignees['"][^\n]*\.insert\(/

function assignmentFiles(): string[] {
  const files = [...walk(join(ROOT, 'lib')), ...walk(join(ROOT, 'app'))]
  return files.filter((file) => {
    const src = readFileSync(file, 'utf8')
    return (TASKS_TABLE.test(src) && ASSIGNEE_WRITE.test(src)) || ASSIGNEES_TABLE_WRITE.test(src)
  }).map((file) => relative(ROOT, file).split('\\').join('/')).sort()
}

describe('every task assignment path routes through delegation', () => {
  const found = assignmentFiles()

  it('finds the known assignment paths (the scan still works)', () => {
    for (const file of ['lib/workflow-engine.ts', 'app/actions/tasks.ts', 'lib/services/task-ownership.ts', 'lib/jobs/escalations.ts']) {
      expect(found).toContain(file)
    }
  })

  it('each file that assigns tasks routes, or is a reviewed exemption', () => {
    const unclassified = found.filter((file) => !(file in ROUTED) && !(file in EXEMPT))
    expect(unclassified, `New assignment path(s): call routeAssignees / routeAssignee from lib/tasks/delegation-server (or add a reviewed exemption): ${unclassified.join(', ')}`).toEqual([])
  })

  it.each(Object.keys(ROUTED))('%s imports and calls the routing function', (file) => {
    const src = readFileSync(join(ROOT, file), 'utf8')
    expect(src).toMatch(/from ['"](@\/lib\/tasks|\.\/tasks|\.|@\/lib\/tasks\/delegation-server|\.\/delegation-server)[^'"]*delegation-server['"]|from ['"]\.\/delegation-server['"]|from ['"]@\/lib\/tasks\/delegation-server['"]/)
    expect(src).toMatch(/\b(routeAssignees|routeAssignee|routeWithSnapshot|delegateSeats)\s*\(/)
  })

  it('exemptions are still real files (stale entries are removed)', () => {
    for (const file of [...Object.keys(EXEMPT), ...Object.keys(ROUTED)]) {
      expect(() => statSync(join(ROOT, file)), file).not.toThrow()
    }
  })
})
