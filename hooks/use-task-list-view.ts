'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { usePermissions } from '@/lib/permissions-context'
import {
  compactFilters, readStoredTaskView, storeTaskView,
  type TaskListFilters, type TaskListSort, type TaskListView,
} from '@/lib/tasks/list-query'

export interface TaskListViewDefaults {
  sort?: TaskListSort | null
  filters?: TaskListFilters | null
}

export interface TaskListViewState {
  /** The search box's text (as typed). */
  search: string
  setSearch: (value: string) => void
  sort: TaskListSort | null
  setSort: (sort: TaskListSort | null) => void
  filters: TaskListFilters
  setFilters: (filters: TaskListFilters) => void
  /** Back to the list's defaults (and forget the person's choice). */
  reset: () => void
  defaults: { sort: TaskListSort | null; filters: TaskListFilters }
  /** What a read sends: the debounced search, the sort, the filters and the viewer's time zone. */
  view: TaskListView
  /** Restored from this browser (false until the person is known). */
  ready: boolean
}

function useDebouncedValue<T>(value: T, ms: number): T {
  const [out, setOut] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setOut(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return out
}

const browserZone = (): string | undefined => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined } catch { return undefined }
}

/**
 * A task list's view state (lib/tasks/list-query.ts): search (debounced,
 * not remembered), sort and filters — starting from the list's defaults,
 * then the person's last choice for this list, remembered per user in this
 * browser. Clearing every filter is remembered too (an empty filter set),
 * so a default such as "In progress" stays cleared until reset.
 */
export function useTaskListView(list: string, defaultsIn: TaskListViewDefaults = {}, opts: { debounceMs?: number } = {}): TaskListViewState {
  const { userId } = usePermissions()
  const defaultsKey = JSON.stringify([defaultsIn.sort ?? null, compactFilters(defaultsIn.filters)])
  // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by value
  const defaults = useMemo(() => ({ sort: defaultsIn.sort ?? null, filters: compactFilters(defaultsIn.filters) }), [defaultsKey])
  const [search, setSearch] = useState('')
  const [sort, setSortState] = useState<TaskListSort | null>(defaults.sort)
  const [filters, setFiltersState] = useState<TaskListFilters>(defaults.filters)
  const [loadedFor, setLoadedFor] = useState<string | null | undefined>(undefined)
  const storageId = `${list}`

  // Restore once the person is known (after hydration); new defaults apply when nothing was chosen.
  useEffect(() => {
    const stored = readStoredTaskView(storageId, userId)
    setSortState(stored?.sort ?? defaults.sort)
    setFiltersState(stored ? stored.filters : defaults.filters)
    setLoadedFor(userId)
  }, [storageId, userId, defaults])

  const remember = useCallback((next: { sort: TaskListSort | null; filters: TaskListFilters }) => {
    storeTaskView(storageId, userId, next)
  }, [storageId, userId])

  const current = useRef({ sort, filters })
  current.current = { sort, filters }
  const setSort = useCallback((next: TaskListSort | null) => {
    setSortState(next)
    remember({ sort: next, filters: current.current.filters })
  }, [remember])
  const setFilters = useCallback((next: TaskListFilters) => {
    const clean = compactFilters(next)
    setFiltersState(clean)
    remember({ sort: current.current.sort, filters: clean })
  }, [remember])
  const reset = useCallback(() => {
    setSortState(defaults.sort)
    setFiltersState(defaults.filters)
    storeTaskView(storageId, userId, null)
  }, [defaults, storageId, userId])

  const debounced = useDebouncedValue(search.trim(), opts.debounceMs ?? 300)
  const view = useMemo<TaskListView>(() => {
    const tz = browserZone()
    return { ...(debounced ? { search: debounced } : {}), sort, filters, ...(tz ? { tz } : {}) }
  }, [debounced, sort, filters])

  return { search, setSearch, sort, setSort, filters, setFilters, reset, defaults, view, ready: loadedFor === userId }
}
