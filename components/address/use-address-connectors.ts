'use client'

import { useQuery } from '@tanstack/react-query'

export interface AddressConnectorOption { id: string; name: string; connector_key: string; provider: 'google' | 'azure'; is_enabled: boolean }

/** The workspace's map connectors (Google Maps Platform / Azure Maps) for a designer's picker. */
export function useAddressConnectors() {
  return useQuery({
    queryKey: ['address-connectors'],
    queryFn: async (): Promise<AddressConnectorOption[]> => {
      const res = await fetch('/api/address/connectors', { credentials: 'same-origin' })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(json?.error ?? 'Could not load map connectors')
      return Array.isArray(json?.connectors) ? json.connectors : []
    },
    staleTime: 60_000,
  })
}
