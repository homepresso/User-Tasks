"use client"

import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { BadgeCheck, Trash2 } from 'lucide-react'
import { Card } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Badge } from '@/components/ui/badge'
import { InlineNotice } from '@/components/ui/inline-notice'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  addWorkspaceDomainAction, listWorkspaceDomainsAction, removeWorkspaceDomainAction, verifyWorkspaceDomainAction,
} from '@/app/actions/workspace-domains'
import type { WorkspaceDomainView } from '@/lib/services/workspace-domains'
import { errText, unwrap } from './shared'

const KEY = ['workspace-domains']

/**
 * Settings → SSO & Directory → Verified domains: claim an email domain,
 * publish its DNS TXT record, verify. The directory (SCIM, directory sync)
 * adds existing accounts of a verified domain from other workspaces straight
 * away; for any other address of someone else's account it sends an
 * invitation the person must accept (lib/directory-sync/consent.ts).
 */
export function VerifiedDomainsCard({ canEdit }: { canEdit: boolean }) {
  const queryClient = useQueryClient()
  const [domain, setDomain] = useState('')
  const [removing, setRemoving] = useState<WorkspaceDomainView | null>(null)
  const { data, error, isLoading } = useQuery({ queryKey: KEY, queryFn: () => unwrap(listWorkspaceDomainsAction()) })
  const refresh = () => queryClient.invalidateQueries({ queryKey: KEY })
  const add = useMutation({ mutationFn: (d: string) => unwrap(addWorkspaceDomainAction(d)), onSuccess: () => { setDomain(''); refresh() } })
  const verify = useMutation({ mutationFn: (id: string) => unwrap(verifyWorkspaceDomainAction(id)), onSuccess: refresh })
  const remove = useMutation({ mutationFn: (id: string) => unwrap(removeWorkspaceDomainAction(id)), onSuccess: () => { setRemoving(null); refresh() } })
  const failure = add.error ?? verify.error ?? remove.error ?? error

  return (
    <Card>
      <h3 className="text-sm font-semibold mb-1 flex items-center gap-2">
        <BadgeCheck size={14} style={{ color: 'var(--theme-primary-text)' }} />
        Verified domains
      </h3>
      <p className="text-xs text-fg-muted">
        When your directory (SCIM or directory sync) lists someone whose address already has a UserTasks account in
        another workspace, they get an invitation and join once they accept it. For addresses on a domain you have
        verified here, they are added straight away. New accounts the directory creates are not affected.
      </p>

      {isLoading && !data ? <p className="text-xs mt-3 text-fg-muted">Loading…</p> : null}
      {failure ? <InlineNotice tone="danger" className="mt-3" message={errText(failure)} /> : null}

      {data && data.length > 0 ? (
        <ul className="mt-4 space-y-3">
          {data.map((d) => (
            <li key={d.id} className="rounded-md border border-border p-3">
              <div className="flex items-center gap-2 min-w-0">
                <span className="text-sm font-medium truncate">{d.domain}</span>
                <Badge tone={d.status === 'verified' ? 'success' : 'warning'} dot>{d.status === 'verified' ? 'Verified' : 'Pending'}</Badge>
                <span className="ml-auto flex gap-2">
                  {canEdit && d.status === 'pending' ? (
                    <Button size="sm" variant="secondary" disabled={verify.isPending} onClick={() => verify.mutate(d.id)}>Check now</Button>
                  ) : null}
                  {canEdit ? (
                    <Button size="sm" variant="ghost" aria-label={`Remove ${d.domain}`} onClick={() => setRemoving(d)}><Trash2 size={14} /></Button>
                  ) : null}
                </span>
              </div>
              {d.status === 'pending' ? (
                <div className="mt-2 text-xs text-fg-muted space-y-1">
                  <p>Add this DNS record at your DNS host, then choose Check now:</p>
                  <p className="font-mono break-all">TXT {d.record.name}</p>
                  <p className="font-mono break-all">{d.record.value}</p>
                  {d.last_error ? <p>Last check: {d.last_error}</p> : null}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      {canEdit ? (
        <form
          className="mt-4 flex gap-2"
          onSubmit={(e) => { e.preventDefault(); if (domain.trim()) add.mutate(domain.trim()) }}
        >
          <Input aria-label="Domain" placeholder="acme.com" value={domain} onChange={(e) => setDomain(e.target.value)} className="max-w-xs" />
          <Button type="submit" size="sm" disabled={add.isPending || !domain.trim()}>Add domain</Button>
        </form>
      ) : null}

      <ConfirmDialog
        open={removing !== null}
        title={`Remove ${removing?.domain ?? 'domain'}?`}
        description="People already added stay. From now on the directory sends invitations again for accounts of this domain that belong to other workspaces."
        confirmLabel="Remove"
        destructive
        busy={remove.isPending}
        onConfirm={() => { if (removing) remove.mutate(removing.id) }}
        onOpenChange={(open) => { if (!open) setRemoving(null) }}
      />
    </Card>
  )
}
