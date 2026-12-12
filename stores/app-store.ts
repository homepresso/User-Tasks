import { create } from 'zustand'
import { persist } from 'zustand/middleware'

type TaskDraftValues = Record<string, unknown>

/**
 * My tasks' default status filter: open work. Tasks waiting for my
 * acceptance keep their own status, so they are in it; "queued" (the
 * filter that adds my teams' unclaimed tasks) is opt-in.
 */
export const DEFAULT_TASK_STATUS_FILTER = ['todo', 'in_progress', 'blocked'] as const

/** The default before v6 (queued tasks of every kind on by default). */
const V5_DEFAULT_STATUS = ['queued', 'todo', 'in_progress', 'blocked']

/**
 * v6: the team queue left My tasks' default (lib/tasks/unified-list.ts). A
 * stored filter that is exactly the old default becomes the new one; one
 * the person chose themselves is kept.
 */
export function withoutDefaultQueued(filters: unknown): unknown {
  if (!filters || typeof filters !== 'object') return filters
  const f = filters as { status?: unknown }
  if (!Array.isArray(f.status) || f.status.length !== V5_DEFAULT_STATUS.length || !V5_DEFAULT_STATUS.every((s) => (f.status as unknown[]).includes(s))) return filters
  return { ...f, status: [...DEFAULT_TASK_STATUS_FILTER] }
}

/**
 * A stored task filter from before queued tasks joined My tasks: a status
 * filter that shows open work (to do) gains "queued". Empty (= all) and
 * other filters are kept as they are.
 */
export function withQueuedStatus(filters: unknown): unknown {
  if (!filters || typeof filters !== 'object') return filters
  const f = filters as { status?: unknown }
  if (!Array.isArray(f.status) || !f.status.includes('todo') || f.status.includes('queued')) return filters
  return { ...f, status: ['queued', ...f.status] }
}

export interface OpenTaskPin { id: string; title: string }

/** At most this many "Open tasks" pins per workspace. */
const OPEN_TASKS_MAX = 6

/**
 * The side menu's "Open tasks" pins of one workspace (B3: pins are kept per
 * workspace, so a task of workspace A is never listed after switching to B).
 * No workspace known yet: none.
 */
export function openTasksFor(byWorkspace: Record<string, OpenTaskPin[]> | undefined, workspaceId: string | null | undefined): OpenTaskPin[] {
  if (!workspaceId) return NO_PINS
  return byWorkspace?.[workspaceId] ?? NO_PINS
}
const NO_PINS: OpenTaskPin[] = []

/** Pin a task in its own workspace's list (most recent first, deduped, capped). */
export function withOpenTask(byWorkspace: Record<string, OpenTaskPin[]>, workspaceId: string, task: OpenTaskPin): Record<string, OpenTaskPin[]> {
  const list = (byWorkspace[workspaceId] ?? []).filter((t) => t.id !== task.id)
  return { ...byWorkspace, [workspaceId]: [task, ...list].slice(0, OPEN_TASKS_MAX) }
}

/** Unpin a task (from whichever workspace lists it). */
export function withoutOpenTask(byWorkspace: Record<string, OpenTaskPin[]>, id: string): Record<string, OpenTaskPin[]> {
  const next: Record<string, OpenTaskPin[]> = {}
  for (const [ws, list] of Object.entries(byWorkspace)) {
    const kept = list.filter((t) => t.id !== id)
    if (kept.length) next[ws] = kept
  }
  return next
}

/**
 * Stored state from before v5: the unkeyed `openTasks` pins can't be told
 * apart by workspace, so they are dropped (they refill as tasks are opened).
 */
export function migrateAppState(persisted: any, version: number): any {
  if (persisted && typeof persisted === 'object') {
    delete persisted.themeId
    delete persisted.customThemes
    if (version < 4) persisted.taskFilters = withQueuedStatus(persisted.taskFilters)
    if (version < 6) persisted.taskFilters = withoutDefaultQueued(persisted.taskFilters)
    if (version < 5) {
      delete persisted.openTasks
      persisted.openTasksByWorkspace = {}
    }
  }
  return persisted
}

interface AppState {
  currentTenantId: string | null
  setCurrentTenant: (id: string | null) => void
  sidebarCollapsed: boolean
  toggleSidebar: () => void
  setSidebarCollapsed: (collapsed: boolean) => void
  taskFilters: {
    status: string[]
    priority: string[]
    sortBy: string
  }
  setTaskFilters: (filters: Partial<AppState['taskFilters']>) => void
  /** Persisted layout preference per asset page (tasks, templates, agents, workflows, data) */
  layoutPreference: Record<string, string>
  setLayoutPreference: (page: string, layout: string) => void
  /** "Open tasks" pins per workspace id (read with openTasksFor). */
  openTasksByWorkspace: Record<string, OpenTaskPin[]>
  /** Pin a task in its own workspace (the task's tenant_id). */
  addOpenTask: (workspaceId: string, task: OpenTaskPin) => void
  removeOpenTask: (id: string) => void
  taskDrafts: Record<string, TaskDraftValues>
  setTaskDraft: (taskId: string, values: TaskDraftValues) => void
  clearTaskDraft: (taskId: string) => void
}

export const useAppStore = create<AppState>()(persist(
  (set) => ({
    currentTenantId: null,
    setCurrentTenant: (id) => set({ currentTenantId: id }),
    sidebarCollapsed: false,
    toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
    setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),
    taskFilters: {
      status: [...DEFAULT_TASK_STATUS_FILTER],
      priority: [],
      sortBy: 'due_date',
    },
    setTaskFilters: (filters) =>
      set((s) => ({ taskFilters: { ...s.taskFilters, ...filters } })),
    layoutPreference: {},
    setLayoutPreference: (page, layout) =>
      set((s) => ({ layoutPreference: { ...s.layoutPreference, [page]: layout } })),
    openTasksByWorkspace: {},
    addOpenTask: (workspaceId, task) =>
      set((s) => (workspaceId ? { openTasksByWorkspace: withOpenTask(s.openTasksByWorkspace ?? {}, workspaceId, task) } : s)),
    removeOpenTask: (id) =>
      set((s) => ({ openTasksByWorkspace: withoutOpenTask(s.openTasksByWorkspace ?? {}, id) })),
    taskDrafts: {},
    setTaskDraft: (taskId, values) =>
      set((s) => {
        // Cap persisted drafts — abandoned ones otherwise pile up in
        // localStorage forever (only submit clears a draft).
        const next = { ...s.taskDrafts, [taskId]: values }
        const keys = Object.keys(next)
        if (keys.length > 20) {
          for (const stale of keys.slice(0, keys.length - 20)) delete next[stale]
        }
        return { taskDrafts: next }
      }),
    clearTaskDraft: (taskId) =>
      set((s) => {
        // No draft: keep the state object, so subscribers don't re-render
        // (the task page calls this on every render without changes).
        if (!(taskId in s.taskDrafts)) return s
        const nextDrafts = { ...s.taskDrafts }
        delete nextDrafts[taskId]
        return { taskDrafts: nextDrafts }
      }),
  }),
  {
    name: 'usertasks-app-state',
    version: 6,
    // v3: the theme is the workspace's (server-rendered) — the personal
    // themeId and per-browser customThemes are dropped from storage.
    // v4: My tasks includes queued tasks (display status "queued"); a saved
    // status filter showing open work gains "queued" so they stay visible.
    // v5: "Open tasks" pins are kept per workspace; the old unkeyed list is dropped.
    migrate: migrateAppState,
  }
))
