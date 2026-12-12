'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, ListChecks, Mail, Pencil, PlaneTakeoff, Route } from 'lucide-react'
import { serverQuery } from '@/lib/server-read'
import { unwrapAction } from '@/lib/action-result'
import { Sheet, SheetContent } from '@/components/ui/sheet'
import { DialogBody } from '@/components/ui/dialog'
import { Avatar } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'
import { InlineNotice } from '@/components/ui/inline-notice'
import { OutOfOfficeDialog } from '@/components/out-of-office/out-of-office-button'
import { useOutOfOffice } from '@/hooks/use-out-of-office'
import { plural } from '@/lib/format/plural'
import { ColourDot, FieldGrid, PathName, PersonRow, ProjectStatusBadge, SectionEmpty, SheetSection, SourceBadge } from './shared'
import { PersonEditForm } from './person-edit-form'
import { personName, type PersonDetail, type PersonLike } from './types'

type Actions = Awaited<ReturnType<typeof serverQuery<'org.personActions'>>>

const shortDate = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
const refName = (p: { display_name: string | null; email: string | null } | null | undefined) => p?.display_name || p?.email || ''

/**
 * A person in context (org chart, lists): attributes, manager chain,
 * direct reports, peers, teams, org units and projects. Editable with
 * org.manage (attributes) / team.change_roles (manager).
 *
 * Their manager (anyone above them in the reporting lines) or an admin
 * (Manage others' delegations and out of office) also gets actions
 * (org.personActions, lib/services/org.ts getPersonActions): out of office
 * for them (the shared dialog; the delegations service checks, audits and
 * tells the person) and their open tasks on My team (managers only — the
 * manager view refuses anyone outside the caller's reporting line).
 */
export function PersonSheet({ userId, onClose, onNavigate, people, canEditProfile, canEditManager }: {
  userId: string | null
  onClose: () => void
  /** Open another person (chain, reports, peers). */
  onNavigate: (id: string) => void
  /** Everyone, for the manager picker. */
  people: readonly PersonLike[]
  canEditProfile: boolean
  canEditManager: boolean
}) {
  const [editing, setEditing] = useState(false)
  const { data, isLoading, error } = useQuery({
    queryKey: ['org', 'person', userId],
    queryFn: () => serverQuery('org.person', { userId: userId! }),
    enabled: !!userId,
  })
  const actions = useQuery({
    queryKey: ['org', 'person-actions', userId],
    queryFn: () => serverQuery('org.personActions', { userId: userId! }),
    enabled: !!userId,
    // No task permissions (or a read error): simply no actions.
    retry: false,
  })
  const canEdit = canEditProfile || canEditManager

  return (
    <Sheet open={!!userId} onOpenChange={(open) => { if (!open) { setEditing(false); onClose() } }}>
      <SheetContent size="md" title={data ? personName(data) : 'Person'}
        description={data ? [data.job_title, data.department].filter(Boolean).join(' · ') || undefined : undefined}>
        <DialogBody className="space-y-6">
          {isLoading || !data ? (
            error ? <InlineNotice tone="danger" message={error instanceof Error ? error.message : 'Could not load this person'} /> : (
              <div className="space-y-3"><Skeleton className="h-12 w-full" /><Skeleton className="h-24 w-full" /><Skeleton className="h-24 w-full" /></div>
            )
          ) : editing ? (
            <PersonEditForm person={data} people={people} canEditProfile={canEditProfile} canEditManager={canEditManager} onDone={() => setEditing(false)} />
          ) : (
            <PersonDetails person={data} actions={actions.data ?? null} onNavigate={onNavigate} onEdit={canEdit ? () => setEditing(true) : undefined} />
          )}
        </DialogBody>
      </SheetContent>
    </Sheet>
  )
}

/**
 * The person panel's content (no sheet): identity, manager actions (only
 * when org.personActions grants some), attributes and the person in context.
 */
export function PersonDetails({ person, actions, onNavigate, onEdit }: {
  person: PersonDetail
  actions: Actions | null
  onNavigate: (id: string) => void
  onEdit?: () => void
}) {
  return (
    <div className="space-y-6" data-person-sheet={person.id}>
      <Identity person={person} onEdit={onEdit} />

      {actions?.basis
        ? <ManagerActions person={person} actions={actions} />
        : <AwayLine userId={person.id} name={personName(person)} />}

      <FieldGrid fields={[
        { label: 'Job title', value: person.job_title },
        { label: 'Department', value: person.department },
        { label: 'Location', value: person.location },
        { label: 'Employee ID', value: person.employee_id },
        { label: 'Cost centre', value: person.cost_center },
        { label: 'Reports', value: person.total_report_count ? `${person.direct_report_count} direct · ${person.total_report_count} total` : 'None' },
      ]} />

      <SheetSection title="Reports to" testId="reports-to">
        {person.manager_chain.length ? (
          <div className="space-y-1">
            <PersonRow person={person.manager_chain[0]} onOpen={onNavigate} />
            {person.manager_chain.length > 1 && (
              <nav aria-label="Manager chain" className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-fg-muted">
                <span className="text-fg-subtle">Chain:</span>
                {[...person.manager_chain].reverse().map((m, i, all) => (
                  <span key={m.id} className="flex min-w-0 items-center gap-1">
                    <button type="button" onClick={() => onNavigate(m.id)} className="truncate rounded-sm hover:text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">{personName(m)}</button>
                    {i < all.length - 1 && <ChevronRight className="size-3 shrink-0 text-fg-subtle" aria-hidden />}
                  </span>
                ))}
              </nav>
            )}
          </div>
        ) : <SectionEmpty>No manager</SectionEmpty>}
        {person.manager_source === 'directory' && <p className="text-xs text-fg-muted">Manager set by directory sync.</p>}
      </SheetSection>

      <PeopleList title="Direct reports" people={person.direct_reports} onNavigate={onNavigate} empty="No direct reports" testId="direct-reports" />
      <PeopleList title="Peers" people={person.peers} onNavigate={onNavigate} empty="No peers" max={8} testId="peers" />

      <SheetSection title="Teams" count={person.teams.length || undefined} testId="teams">
        {person.teams.length ? (
          <ul className="space-y-1.5">
            {person.teams.map((t) => (
              <li key={t.id} className="flex min-w-0 items-center gap-2">
                <ColourDot colour={t.colour} />
                <PathName path={t.path} name={t.name} />
                {t.is_lead ? <Badge tone="brand">Lead</Badge>
                  : t.role && t.role !== 'member' ? <Badge tone="neutral" className="capitalize">{t.role}</Badge> : null}
              </li>
            ))}
          </ul>
        ) : <SectionEmpty>Not in a team</SectionEmpty>}
      </SheetSection>

      <SheetSection title="Org units" count={person.org_units.length || undefined} testId="org-units">
        {person.org_units.length ? (
          <ul className="space-y-1.5">
            {person.org_units.map((u) => (
              <li key={u.id} className="flex min-w-0 items-center gap-2">
                <PathName path={u.path} name={u.name} />
                {u.is_head && <Badge tone="brand">Head</Badge>}
                {u.is_primary && <Badge tone="neutral">Primary</Badge>}
              </li>
            ))}
          </ul>
        ) : <SectionEmpty>No org unit</SectionEmpty>}
      </SheetSection>

      {person.projects && (
        <SheetSection title="Projects" count={person.projects.length || undefined} testId="projects">
          {person.projects.length ? (
            <ul className="space-y-1.5">
              {person.projects.map((p) => (
                <li key={p.id} className="flex min-w-0 items-center gap-2">
                  <ColourDot colour={p.colour} />
                  <Link href={`/org/projects/${p.id}`} className="min-w-0 truncate text-ui text-primary-text hover:underline" title={p.name}>{p.name}</Link>
                  <span className="shrink-0 font-mono text-2xs text-fg-subtle">{p.key}</span>
                  <ProjectStatusBadge status={p.status} />
                  {(p.role || !p.direct) && <span className="ml-auto shrink-0 text-xs text-fg-muted">{[p.role, p.direct ? null : 'via team'].filter(Boolean).join(' · ')}</span>}
                </li>
              ))}
            </ul>
          ) : <SectionEmpty>No projects</SectionEmpty>}
        </SheetSection>
      )}
    </div>
  )
}

/** Avatar, email and source; the name is the sheet title (not repeated). */
function Identity({ person, onEdit }: { person: PersonDetail; onEdit?: () => void }) {
  return (
    <div className="flex items-center gap-3">
      <Avatar name={personName(person)} src={person.avatar_url} size="lg" />
      <div className="min-w-0 flex-1 space-y-1">
        {person.email
          ? <a href={`mailto:${person.email}`} className="flex min-w-0 items-center gap-1.5 text-ui text-fg-muted hover:text-fg" title={person.email}>
              <Mail className="size-3.5 shrink-0" aria-hidden /><span className="truncate">{person.email}</span>
            </a>
          : <p className="text-ui text-fg-subtle">No email</p>}
        <SourceBadge source={person.profile_source} />
      </div>
      {onEdit && <Button size="sm" variant="secondary" leadingIcon={<Pencil />} onClick={onEdit} data-person-edit>Edit</Button>}
    </div>
  )
}

/** Out of office now, for anyone viewing (the same away status assignee pickers show). */
function AwayLine({ userId, name }: { userId: string; name: string }) {
  const { data } = useQuery({
    queryKey: ['out-of-office', 'away', userId],
    queryFn: async () => {
      const { awayStatusAction } = await import('@/app/actions/delegations')
      return unwrapAction(await awayStatusAction([userId]))
    },
    staleTime: 60_000,
  })
  const away = data?.[userId]
  if (!away) return null
  return (
    <InlineNotice tone="warning" title={`${name} is out of office${away.until ? ` until ${shortDate(away.until)}` : ''}`} data-person-away>
      {away.delegate ? `New tasks go to ${refName(away.delegate)}.` : 'New tasks still go to them.'}
      {away.message ? ` “${away.message}”` : ''}
    </InlineNotice>
  )
}

/** "Out of office until 12 Dec · tasks go to Ben" (or scheduled / not set). */
function oooSummary(view: ReturnType<typeof useOutOfOffice>['data']): { text: string; tone: 'warning' | 'info' | 'neutral' } | null {
  if (!view) return null
  if (view.migration_pending) return { text: 'Out of office is not available yet', tone: 'neutral' }
  const delegate = view.delegate ? ` · tasks go to ${refName(view.delegate)}` : ''
  if (view.active) return { text: `Out of office ${view.ends_at ? `until ${shortDate(view.ends_at)}` : 'until turned off'}${delegate}`, tone: 'warning' }
  if (view.enabled && view.starts_at) return { text: `Out of office from ${shortDate(view.starts_at)}${view.ends_at ? ` to ${shortDate(view.ends_at)}` : ''}${delegate}`, tone: 'info' }
  return { text: 'Not out of office', tone: 'neutral' }
}

/** For their manager or an admin: out of office, their tasks, routing rules. */
function ManagerActions({ person, actions }: { person: PersonDetail; actions: Actions }) {
  const [oooOpen, setOooOpen] = useState(false)
  const name = personName(person)
  const ooo = useOutOfOffice(person.id, { enabled: actions.out_of_office })
  const summary = oooSummary(ooo.data)
  const workload = useQuery({
    queryKey: ['team-tasks', 'person-panel', person.id],
    queryFn: () => serverQuery('tasks.reports', { indirect: actions.tasks?.indirect ?? false, person: person.id }),
    enabled: !!actions.tasks,
    staleTime: 60_000,
    retry: false,
  })
  const load = workload.data?.reports.find((r) => r.user.id === person.id)
  const tasksHref = `/tasks/team?person=${encodeURIComponent(person.id)}${actions.tasks?.indirect ? '&indirect=1' : ''}`

  return (
    <Card variant="inset" padding="sm" className="space-y-3" data-person-actions={actions.basis ?? ''}>
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p className="text-xs font-medium text-fg-muted">{actions.basis === 'manager' ? 'As their manager' : 'As an administrator'}</p>
        {load && (
          <p className="num text-xs text-fg-muted" data-person-workload>
            {plural(load.open, 'open task')}{load.overdue ? <> · <span className="text-danger">{load.overdue} overdue</span></> : null}
          </p>
        )}
      </div>
      {actions.out_of_office && summary && (
        <p className="flex items-center gap-2 text-ui" data-person-ooo-status={summary.tone}>
          <PlaneTakeoff className={summary.tone === 'warning' ? 'size-4 shrink-0 text-warning' : 'size-4 shrink-0 text-fg-muted'} aria-hidden />
          <span className={summary.tone === 'neutral' ? 'text-fg-muted' : 'text-fg'}>{summary.text}</span>
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        {actions.out_of_office && (
          <Button size="sm" variant="secondary" leadingIcon={<PlaneTakeoff />} onClick={() => setOooOpen(true)} aria-haspopup="dialog" data-person-action="out-of-office">
            {ooo.data?.enabled ? 'Change out of office' : 'Set out of office'}
          </Button>
        )}
        {actions.tasks && (
          <Button size="sm" variant="secondary" leadingIcon={<ListChecks />} asChild data-person-action="tasks">
            <Link href={tasksHref}>View tasks</Link>
          </Button>
        )}
        {actions.out_of_office && (
          <Button size="sm" variant="ghost" leadingIcon={<Route />} asChild data-person-action="routing">
            <Link href={`/settings/out-of-office?user=${encodeURIComponent(person.id)}`}>Routing rules</Link>
          </Button>
        )}
      </div>
      {oooOpen && <OutOfOfficeDialog open={oooOpen} onOpenChange={setOooOpen} user={{ id: person.id, name }} />}
    </Card>
  )
}

function PeopleList({ title, people, onNavigate, empty, max = 20, testId }: { title: string; people: PersonLike[]; onNavigate: (id: string) => void; empty: string; max?: number; testId?: string }) {
  return (
    <SheetSection title={title} count={people.length || undefined} testId={testId}>
      {people.length ? (
        <ul className="grid gap-x-6 gap-y-0.5 min-[420px]:grid-cols-2">
          {people.slice(0, max).map((p) => <li key={p.id} className="min-w-0"><PersonRow person={p} onOpen={onNavigate} /></li>)}
          {people.length > max && <li className="self-center text-xs text-fg-muted">+{people.length - max} more</li>}
        </ul>
      ) : <SectionEmpty>{empty}</SectionEmpty>}
    </SheetSection>
  )
}
