"use client"

import { serverQuery } from '@/lib/server-read'
import { useQuery } from '@tanstack/react-query'
import { usePermissions } from '@/lib/permissions-context'
import { useWorkspaceId } from '@/lib/dashboard-auth-context'
import { GovernanceTabs } from '@/components/governance/governance-tabs'

export default function GovernancePage() {
  const { can } = usePermissions()
  // `||`, not `??`: an empty id must wait like a missing one.
  const tenantId: string | null = useWorkspaceId() || null

  const { data } = useQuery({
    queryKey: ['governance', tenantId],
    queryFn: () => serverQuery('governance.settingsPage', { tenantId: tenantId! }),
    enabled: can('team.change_roles') && !!tenantId,
  })

  if (!can('team.change_roles')) {
    return <p className="text-sm text-fg-muted">Not authorized.</p>
  }

  if (!tenantId) {
    return null
  }

  return (
    <GovernanceTabs
      roles={data?.roles ?? []}
      users={data?.users ?? []}
      retentionPolicies={data?.retentionPolicies ?? []}
      auditLog={data?.auditLog ?? []}
    />
  )
}
