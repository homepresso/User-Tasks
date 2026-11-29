'use client'

import { useQuery } from '@tanstack/react-query'
import { serverRead } from '@/lib/server-read'

/** People / teams / roles for the config panel's pickers (shared by node-config-panel and user-task-config). */

const OPTION_QUERY = { staleTime: 60_000, refetchOnWindowFocus: false } as const

export function useUserOptions(queryKey: string) {
  return useQuery({
    queryKey: [queryKey],
    queryFn: async () => (await serverRead('automations.userOptions')).data ?? [],
    ...OPTION_QUERY,
  })
}

export function useTeamOptions(queryKey: string) {
  return useQuery({
    queryKey: [queryKey],
    queryFn: async () => (await serverRead('automations.teamOptions')).data ?? [],
    ...OPTION_QUERY,
  })
}

export function useRoleOptions(queryKey: string) {
  return useQuery({
    queryKey: [queryKey],
    queryFn: async () => (await serverRead('automations.roleOptions')).data ?? [],
    ...OPTION_QUERY,
  })
}
