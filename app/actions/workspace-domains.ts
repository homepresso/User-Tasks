'use server'

import type { ActionResult } from '@/lib/action-result'
import { runAction } from '@/lib/actions/run-action'
import { fromSession } from '@/lib/services/context'
import type { WorkspaceDomainView } from '@/lib/services/workspace-domains'

/** Settings → SSO & Directory → Verified domains (lib/services/workspace-domains). */
export async function listWorkspaceDomainsAction(): Promise<ActionResult<WorkspaceDomainView[]>> {
  return runAction('listWorkspaceDomains', 'Could not load the verified domains.', async () =>
    (await import('@/lib/services/workspace-domains')).listWorkspaceDomains(await fromSession()))
}

export async function addWorkspaceDomainAction(domain: string): Promise<ActionResult<WorkspaceDomainView>> {
  return runAction('addWorkspaceDomain', 'Could not add the domain.', async () =>
    (await import('@/lib/services/workspace-domains')).addWorkspaceDomain(await fromSession(), { domain }))
}

export async function verifyWorkspaceDomainAction(id: string): Promise<ActionResult<WorkspaceDomainView>> {
  return runAction('verifyWorkspaceDomain', 'Could not check the domain.', async () =>
    (await import('@/lib/services/workspace-domains')).verifyWorkspaceDomain(await fromSession(), id))
}

export async function removeWorkspaceDomainAction(id: string): Promise<ActionResult<{ removed: true; id: string }>> {
  return runAction('removeWorkspaceDomain', 'Could not remove the domain.', async () =>
    (await import('@/lib/services/workspace-domains')).removeWorkspaceDomain(await fromSession(), id))
}
