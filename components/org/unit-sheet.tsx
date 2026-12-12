'use client'

import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import { serverQuery } from '@/lib/server-read'
import { ChevronRight, Users } from 'lucide-react'
import { Sheet, SheetContent } from '@/components/ui/sheet'
import { DialogBody } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { Badge } from '@/components/ui/badge'
import { InlineNotice } from '@/components/ui/inline-notice'
import { ColourDot, KindBadge, PersonRow, ProjectStatusBadge, SectionEmpty, SheetSection, SourceBadge } from './shared'

/** An org unit in context: path, head, sub-units, members, teams, projects. */
export function UnitSheet({ unitId, onClose, onNavigate, onPerson }: {
  unitId: string | null
  onClose: () => void
  onNavigate: (id: string) => void
  onPerson?: (id: string) => void
}) {
  const { data, error } = useQuery({
    queryKey: ['org', 'unit', unitId],
    queryFn: () => serverQuery('org.unit', { unitId: unitId! }),
    enabled: !!unitId,
  })
  return (
    <Sheet open={!!unitId} onOpenChange={(open) => { if (!open) onClose() }}>
      <SheetContent size="md" title={data?.name ?? 'Org unit'} description={data ? `${data.headcount} people` : undefined}>
        <DialogBody className="space-y-6">
        {!data ? (
          error ? <InlineNotice tone="danger" message={error instanceof Error ? error.message : 'Could not load this unit'} /> : <div className="space-y-3"><Skeleton className="h-12 w-full" /><Skeleton className="h-32 w-full" /></div>
        ) : (
          <div className="space-y-6" data-unit-sheet={data.id}>
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <KindBadge kind={data.kind} />
                <SourceBadge source={data.source} detached={data.detached} />
              </div>
              {data.path.length > 0 && (
                <nav aria-label="Parent units" className="flex flex-wrap items-center gap-x-1 gap-y-0.5 text-xs text-fg-muted">
                  {data.path.map((p) => (
                    <span key={p.id} className="flex items-center gap-1">
                      <button type="button" onClick={() => onNavigate(p.id)} className="rounded-sm hover:text-fg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">{p.name}</button>
                      <ChevronRight className="size-3 text-fg-subtle" aria-hidden />
                    </span>
                  ))}
                  <span className="text-fg">{data.name}</span>
                </nav>
              )}
              {data.description && <p className="text-ui text-fg-muted">{data.description}</p>}
            </div>
            <SheetSection title="Head">
              {data.head ? <PersonRow person={data.head} onOpen={onPerson} /> : <SectionEmpty>No head</SectionEmpty>}
            </SheetSection>
            {data.children.length > 0 && (
              <SheetSection title="Sub-units" count={data.children.length}>
                <ul className="space-y-0.5">
                  {data.children.map((c) => (
                    <li key={c.id}>
                      <button type="button" onClick={() => onNavigate(c.id)} title={c.name}
                        className="group -mx-2 flex w-[calc(100%+1rem)] items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left hover:bg-subtle focus-visible:bg-subtle focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40">
                        <span className="truncate text-ui text-fg">{c.name}</span>
                        <span className="flex shrink-0 items-center gap-1 text-xs tabular-nums text-fg-muted"><Users className="size-3" aria-hidden />{c.headcount}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </SheetSection>
            )}
            <SheetSection title="Members" count={data.members.length || undefined}>
              {data.members.length ? (
                <ul className="grid gap-x-6 gap-y-0.5 min-[420px]:grid-cols-2">
                  {data.members.map((m) => (
                    <li key={m.id} className="min-w-0">
                      <PersonRow person={m} onOpen={onPerson} sub={[m.role, m.is_primary ? null : 'secondary'].filter(Boolean).join(' · ') || m.job_title} />
                    </li>
                  ))}
                </ul>
              ) : <SectionEmpty>No direct members{data.headcount ? ` (${data.headcount} in sub-units)` : ''}</SectionEmpty>}
            </SheetSection>
            {data.teams.length > 0 && (
              <SheetSection title="Teams" count={data.teams.length}>
                <ul className="flex flex-wrap gap-1.5">
                  {data.teams.map((t) => <li key={t.id}><Badge tone="neutral" title={t.name}><ColourDot colour={t.colour} className="mr-1" />{t.name}</Badge></li>)}
                </ul>
              </SheetSection>
            )}
            {data.projects && data.projects.length > 0 && (
              <SheetSection title="Projects" count={data.projects.length}>
                <ul className="space-y-1.5">
                  {data.projects.map((p) => (
                    <li key={p.id} className="flex min-w-0 items-center gap-2">
                      <Link href={`/org/projects/${p.id}`} className="min-w-0 truncate text-ui text-primary-text hover:underline" title={p.name}>{p.name}</Link>
                      <ProjectStatusBadge status={p.status} />
                    </li>
                  ))}
                </ul>
              </SheetSection>
            )}
          </div>
        )}
        </DialogBody>
      </SheetContent>
    </Sheet>
  )
}
