'use client'

import { cn } from '@/lib/utils'
import { Avatar } from '@/components/ui/avatar'
import { CheckCircle, Clock, PauseCircle, XCircle } from 'lucide-react'
import { useState } from 'react'
import { assigneesLabel } from '@/lib/tasks/multi-assignee'

interface Collaborator {
  id: string
  user_id: string
  role: string
  acceptance_status: string
  user: { id: string; display_name: string; avatar_url: string | null; email: string }
  /** How many collaborators the task has in all (tasks.collaborators lists only the first ones of a big task). */
  collaborator_total?: number
}

interface CollaboratorBarProps {
  collaborators: Collaborator[]
  compact?: boolean
}

/** Acceptance → icon and semantic tone (text / dot classes). */
const statusConfig: Record<string, { icon: typeof CheckCircle; text: string; dot: string }> = {
  accepted: { icon: CheckCircle, text: 'text-success', dot: 'bg-success' },
  pending: { icon: Clock, text: 'text-warning', dot: 'bg-warning' },
  held: { icon: PauseCircle, text: 'text-warning', dot: 'bg-warning' },
  rejected: { icon: XCircle, text: 'text-danger', dot: 'bg-danger' },
}

export function CollaboratorBar({ collaborators, compact }: CollaboratorBarProps) {
  const [expanded, setExpanded] = useState(false)

  if (!collaborators.length) return null
  const shown = compact ? 3 : 5
  const total = Math.max(collaborators[0]?.collaborator_total ?? 0, collaborators.length)
  const names = collaborators.map((c) => c.user?.display_name || c.user?.email || '')

  return (
    <div className="relative">
      {/* Avatar stack */}
      <button
        type="button"
        onClick={() => setExpanded(!expanded)}
        aria-expanded={expanded}
        aria-label={total > collaborators.length ? `${total.toLocaleString('en-US')} collaborators: ${assigneesLabel({ names, total })}` : `${collaborators.length} collaborators: ${collaborators.map((c) => `${c.user?.display_name || c.user?.email || ''} (${c.acceptance_status})`).join(', ')}`}
        className="flex items-center -space-x-1.5 transition-opacity hover:opacity-80"
      >
        {collaborators.slice(0, shown).map((c) => {
          const name = c.user?.display_name || c.user?.email || ''
          const status = statusConfig[c.acceptance_status] ?? statusConfig.pending
          return (
            <span key={c.user_id} className="relative">
              <Avatar name={name} src={c.user?.avatar_url ?? undefined} size="md" ring />
              <span aria-hidden className={cn('absolute -bottom-0.5 -right-0.5 size-2.5 rounded-full ring-2 ring-panel', status.dot)} />
            </span>
          )
        })}
        {total > shown && (
          <span className="num flex size-7 items-center justify-center rounded-full bg-muted text-2xs font-medium text-fg-muted ring-2 ring-panel">
            +{(total - shown).toLocaleString('en-US')}
          </span>
        )}
      </button>

      {/* Expanded list */}
      {expanded && (
        <div className="absolute right-0 top-full z-50 mt-1 max-h-96 w-64 max-w-[calc(100vw-2rem)] space-y-0.5 overflow-y-auto rounded-lg bg-elevated p-1.5 shadow-elev-2 max-md:left-0 max-md:right-auto">
          <p className="px-2 py-1 text-xs font-medium text-fg-muted">
            Collaborators <span className="num">({total.toLocaleString('en-US')})</span>
          </p>
          {collaborators.map((c) => {
            const name = c.user?.display_name || c.user?.email || ''
            const status = statusConfig[c.acceptance_status] ?? statusConfig.pending
            const StatusIcon = status.icon
            return (
              <div key={c.user_id} className="flex items-center gap-2 rounded-md px-2 py-1.5">
                <Avatar name={name} src={c.user?.avatar_url ?? undefined} size="sm" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-ui font-medium text-fg">{name}</p>
                  <p className={cn('text-xs', status.text)}>
                    {c.role === 'lead' && '★ '}
                    {c.acceptance_status.charAt(0).toUpperCase() + c.acceptance_status.slice(1)}
                  </p>
                </div>
                <StatusIcon className={cn('size-3.5 shrink-0', status.text)} aria-hidden />
              </div>
            )
          })}
          {total > collaborators.length && (
            <p className="px-2 py-1 text-xs text-fg-muted" data-collaborators-more>and {(total - collaborators.length).toLocaleString('en-US')} more</p>
          )}
        </div>
      )}
    </div>
  )
}
