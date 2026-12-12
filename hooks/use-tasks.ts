import { useQuery, useQueryClient } from '@tanstack/react-query'
import { serverQuery } from '@/lib/server-read'
import { useEffect, useState } from 'react'
import { useWorkspaceId } from '@/lib/dashboard-auth-context'
import { getCurrentTenantId } from '@/lib/get-user-id'
import { useDebounced, useRealtime, useRealtimeUserId } from '@/hooks/use-realtime'
import type { RealtimeFilter } from '@/lib/realtime/topics'
import { QUEUE_PRIORITIES, type QueuePriority } from '@/lib/tasks/queue-rules'

interface TaskFilters {
  status?: string[]
  priority?: string[]
  tenantId?: string | null
  dueRange?: 'overdue' | 'today' | 'week' | 'month' | null
  assigneeId?: string | null
  search?: string
  sortBy?: string
  sortDir?: 'asc' | 'desc'
  /** The unified My tasks list: queued tasks included, each with display_status / queue_action. */
  mine?: boolean
}

/**
 * Due-range cutoff in the browser's local time (end of today/week/month),
 * as the list read's dueBefore (exclusive) / dueBy (inclusive) bound.
 */
function dueCutoff(dueRange: TaskFilters['dueRange']): { dueBefore?: string; dueBy?: string } {
  if (!dueRange) return {}
  const now = new Date()
  if (dueRange === 'overdue') return { dueBefore: now.toISOString() }
  if (dueRange === 'today') {
    const endOfDay = new Date(now)
    endOfDay.setHours(23, 59, 59, 999)
    return { dueBy: endOfDay.toISOString() }
  }
  if (dueRange === 'week') {
    const endOfWeek = new Date(now)
    endOfWeek.setDate(endOfWeek.getDate() + (7 - endOfWeek.getDay()))
    return { dueBy: endOfWeek.toISOString() }
  }
  const endOfMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0)
  return { dueBy: endOfMonth.toISOString() }
}

export function useTasks(filters: TaskFilters) {
  const queryClient = useQueryClient()
  const [scope, setScope] = useState<RealtimeFilter | null>(null)

  const query = useQuery({
    queryKey: ['tasks', filters],
    queryFn: () => serverQuery('tasks.list', {
      status: filters.status,
      // Only task_priority values (the read refuses anything else).
      priority: filters.priority?.filter((p): p is QueuePriority => (QUEUE_PRIORITIES as readonly string[]).includes(p)),
      tenantId: filters.tenantId,
      ...dueCutoff(filters.dueRange),
      assigneeId: filters.assigneeId,
      search: filters.search,
      sortBy: filters.sortBy,
      sortDir: filters.sortDir,
      mine: filters.mine,
    }),
  })

  // Scope to the current workspace — an unfiltered subscription refetched
  // this (often large) list for every task change in every tenant the
  // realtime policy exposes. Re-read after a workspace switch (the profile
  // changes); no workspace known: no subscription (polling covers it).
  const workspaceId = useWorkspaceId()
  useEffect(() => {
    let cancelled = false
    getCurrentTenantId()
      .then((tenantId) => { if (!cancelled) setScope(tenantId ? { column: 'tenant_id', value: tenantId } : null) })
      .catch(() => { /* tenant unknown → no subscription; polling covers it */ })
    return () => { cancelled = true }
  }, [workspaceId])

  // Bursts (workflow runs touching many tasks) collapse into one refetch.
  const invalidate = useDebounced(() => queryClient.invalidateQueries({ queryKey: ['tasks'] }), 300)
  useRealtime('tasks', scope, invalidate)
  // My tasks: a collaboration invitation (task_assignees) queues a task too.
  const userId = useRealtimeUserId()
  useRealtime('task_assignees', filters.mine && userId ? { column: 'user_id', value: userId } : null, invalidate)

  return query
}
