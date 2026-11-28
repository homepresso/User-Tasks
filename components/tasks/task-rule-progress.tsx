'use client'

import { useQuery } from '@tanstack/react-query'
import { serverRead } from '@/lib/server-read'
import type { TaskRuleProgress } from '@/lib/services/task-rules'

/**
 * A task's rule in plain words (lib/services/task-rules.ts): each condition's
 * count ("Approved 3 of 5"), whom it still waits on, the open approval level,
 * or — once decided — which condition decided it. Shown on the task page for
 * tasks several people respond to; nothing for ordinary tasks.
 */
export function TaskRuleProgressLine({ taskId, status }: { taskId: string; status?: string | null }) {
  const { data } = useQuery({
    queryKey: ['task-rule-progress', taskId, status ?? ''],
    queryFn: async () => ((await serverRead('tasks.ruleProgress', { taskId })).data ?? null) as TaskRuleProgress | null,
    staleTime: 15_000,
  })
  if (!data) return null
  return <RuleProgressView progress={data} />
}

export function RuleProgressView({ progress, compact = false }: { progress: TaskRuleProgress; compact?: boolean }) {
  const tone = progress.state === 'decided' ? 'text-success' : progress.state === 'impossible' ? 'text-warning' : 'text-fg-muted'
  return (
    <div className={`flex min-w-0 flex-wrap items-center gap-1.5 ${compact ? 'text-2xs' : 'text-xs'}`} data-task-rule-progress={progress.state}>
      <span className="font-medium text-fg">{progress.state === 'decided' ? `Decided${progress.outcome ? ` ${progress.outcome}` : ''}` : 'Rule'}</span>
      {progress.stage && progress.state !== 'decided' && <span className="rounded bg-subtle px-1.5 py-0.5 text-fg-muted">{progress.stage.label} ({progress.stage.index + 1} of {progress.stage.of})</span>}
      {progress.progress.slice(0, compact ? 3 : 8).map((p, i) => (
        <span key={i} className={`rounded-full border px-1.5 py-0.5 ${p.met ? 'border-success/40 text-success' : 'border-border text-fg'}`} title={p.note}>
          {p.label}: <span className="num">{p.have}</span> of <span className="num">{p.need}</span>
        </span>
      ))}
      {progress.state === 'decided' && progress.decided_by && <span className={tone}>{progress.decided_by}</span>}
      {progress.state === 'waiting' && progress.waiting_on.length > 0 && <span className={tone}>waiting on {progress.waiting_on.join(', ')}</span>}
      {progress.state === 'impossible' && <span className={tone}>cannot be met any more</span>}
    </div>
  )
}
