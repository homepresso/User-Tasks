"use client"

import Link from "next/link"
import { useMemo, useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ChevronRight, ClipboardList, FileText, History, Inbox, Save, Star } from "lucide-react"
import { PageHeader } from "@/components/ui/page-header"
import { SearchInput } from "@/components/ui/input"
import { EmptyState } from "@/components/ui/empty-state"
import { Skeleton } from "@/components/ui/skeleton"
import { InlineNotice } from "@/components/ui/inline-notice"
import { Button } from "@/components/ui/button"
import { useAvailableFormsState } from "@/components/layout/available-forms-menu"
import { FavoriteStar, useFavoriteForms } from "@/components/home/favorite-star"
import { useFormDrafts } from "@/components/home/favorite-forms-section"
import { HOME_QUERY_KEY, ProgressPill } from "@/components/home/shared"
import { serverQuery } from "@/lib/server-read"
import { formAppPath, formHref } from "@/lib/forms/form-paths"
import { formatRelative } from "@/lib/format/date"
import { formsHubSections, openableDrafts } from "@/lib/mobile/forms-hub"
import { usePermissions } from "@/lib/permissions-context"
import type { AvailableForm } from "@/lib/forms/available-forms"
import type { MySubmission } from "@/lib/services/home"

const SUBMISSIONS_PAGE = 10

/**
 * Forms (/fill): the forms this person can fill in or use to start a
 * request — search, favourites, recently used, every form A–Z — plus their
 * drafts and their own submissions (where each request is now). The phone
 * tab bar's Forms tab; also reachable from the More menu and on desktop by
 * URL. Built on permission-filtered reads only (lib/mobile/forms-hub.ts).
 */
export function FormsHub() {
  const { can } = usePermissions()
  const allowed = can("forms.submit")
  const { forms: openable, loading } = useAvailableFormsState()
  const favorites = useFavoriteForms()
  const { drafts: allDrafts } = useFormDrafts()
  // Only drafts of forms they can open now.
  const drafts = useMemo(() => (loading ? [] : openableDrafts(allDrafts, openable)), [allDrafts, openable, loading])
  const [query, setQuery] = useState("")
  const [notice, setNotice] = useState<string | null>(null)
  const [subLimit, setSubLimit] = useState(SUBMISSIONS_PAGE)
  const submissions = useQuery({
    queryKey: [...HOME_QUERY_KEY, "home.submissions", { limit: subLimit, offset: 0, status: "all" }],
    queryFn: async () => (await serverQuery("home.submissions", { limit: subLimit, offset: 0, status: "all" } as never)) as unknown as { submissions: MySubmission[]; total: number },
    enabled: allowed,
    staleTime: 15_000,
  })
  const favoriteIds = useMemo(() => new Set(favorites.forms.map((f) => f.id)), [favorites.forms])
  const sections = useMemo(
    () => formsHubSections({ openable, favoriteIds, submissions: submissions.data?.submissions ?? [], query }),
    [openable, favoriteIds, submissions.data, query],
  )

  if (!allowed) {
    return (
      <div className="mx-auto max-w-3xl">
        <PageHeader title="Forms" />
        <EmptyState icon={ClipboardList} title="No forms for you here" description="Your role doesn’t include filling in forms. Ask a workspace admin if you need to." />
      </div>
    )
  }

  const subs = submissions.data?.submissions ?? []
  return (
    <div className="mx-auto max-w-3xl space-y-6" data-forms-hub>
      <PageHeader className="mb-0" title="Forms" description="Fill in a form or start a request, and see where your requests are." />
      <div className="sticky -top-4 z-10 -mx-4 bg-bg px-4 py-2 md:static md:mx-0 md:p-0">
        <SearchInput value={query} onValueChange={setQuery} placeholder="Search forms" aria-label="Search forms" enterKeyHint="search" data-forms-hub-search />
      </div>
      {notice && <InlineNotice tone="danger" message={notice} onDismiss={() => setNotice(null)} />}

      {loading ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading forms">
          {[0, 1, 2, 3].map((i) => <Skeleton key={i} className="h-14 rounded-lg" />)}
        </div>
      ) : sections.searching ? (
        sections.matches.length ? (
          <FormList label={`Forms matching “${query.trim()}”`} forms={sections.matches} onError={setNotice} />
        ) : (
          <EmptyState size="sm" variant="no-results" title={`No forms match “${query.trim()}”`} description="Try another word, or #tag." action={{ label: "Clear search", onClick: () => setQuery("") }} />
        )
      ) : openable.length === 0 && drafts.length === 0 ? (
        <EmptyState icon={ClipboardList} title="No forms shared with you yet" description="When a form is shared with you or your team, it shows up here." />
      ) : (
        <>
          {drafts.length > 0 && (
            <section aria-labelledby="forms-drafts" data-forms-hub-drafts>
              <SectionTitle id="forms-drafts" icon={Save}>Continue a draft</SectionTitle>
              <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border bg-panel">
                {drafts.map((d) => (
                  <li key={d.form_id}>
                    <RowLink href={formAppPath(d.form_id)} title={d.form_name} subtitle={`Saved ${formatRelative(d.updated_at)}`} icon={Save} />
                  </li>
                ))}
              </ul>
            </section>
          )}
          {sections.favorites.length > 0 && (
            <FormList id="forms-favorites" label="Favourites" icon={Star} forms={sections.favorites} onError={setNotice} />
          )}
          {sections.recent.length > 0 && (
            <FormList id="forms-recent" label="Recently used" icon={History} forms={sections.recent} onError={setNotice} />
          )}
          {sections.all.length > 0 && (
            <FormList id="forms-all" label="All forms" icon={FileText} forms={sections.all} onError={setNotice} />
          )}
        </>
      )}

      {!sections.searching && (
        <section aria-labelledby="forms-submissions" data-forms-hub-submissions>
          <SectionTitle id="forms-submissions" icon={Inbox}>My submissions</SectionTitle>
          {submissions.isPending ? (
            <div className="space-y-2">{[0, 1].map((i) => <Skeleton key={i} className="h-16 rounded-lg" />)}</div>
          ) : submissions.isError ? (
            <InlineNotice tone="danger" message="Your submissions couldn’t be loaded." />
          ) : subs.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-4 py-5 text-center text-ui text-fg-muted">When you submit a form, it shows up here with where its request is now.</p>
          ) : (
            <>
              <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border bg-panel">
                {subs.map((s) => <SubmissionRow key={s.submission_id} s={s} />)}
              </ul>
              {(submissions.data?.total ?? 0) > subs.length && (
                <Button variant="secondary" className="mt-2 w-full" onClick={() => setSubLimit((n) => n + SUBMISSIONS_PAGE)} loading={submissions.isFetching}>
                  Show more
                </Button>
              )}
            </>
          )}
        </section>
      )}
    </div>
  )
}

function SectionTitle({ id, icon: Icon, children }: { id: string; icon: typeof FileText; children: React.ReactNode }) {
  return (
    <h2 id={id} className="mb-2 flex items-center gap-2 text-sm font-semibold text-fg">
      <Icon className="size-4 text-fg-muted" aria-hidden /> {children}
    </h2>
  )
}

function FormList({ id, label, icon, forms, onError }: {
  id?: string
  label: string
  icon?: typeof FileText
  forms: AvailableForm[]
  onError: (message: string) => void
}) {
  const headingId = id ?? "forms-matches"
  return (
    <section aria-labelledby={headingId} data-forms-hub-list={id ?? "matches"}>
      <SectionTitle id={headingId} icon={icon ?? FileText}>{label}</SectionTitle>
      <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border bg-panel">
        {forms.map((f) => (
          <li key={f.id} className="relative flex items-center" data-forms-hub-form={f.id}>
            <RowLink href={formHref(f)} title={f.name} subtitle={f.description} icon={FileText} className="pr-12" chevron={false} />
            <span className="absolute right-1 top-1/2 -translate-y-1/2">
              <FavoriteStar formId={f.id} name={f.name} description={f.description} size={18} onError={onError}
                className="inline-flex size-11 items-center justify-center rounded-md" />
            </span>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** One tappable row: icon tile, title, one line of detail, chevron. At least 56px tall. */
function RowLink({ href, title, subtitle, icon: Icon, className, chevron = true }: { href: string; title: string; subtitle?: string | null; icon: typeof FileText; className?: string; chevron?: boolean }) {
  return (
    <Link href={href} className={`flex min-h-14 w-full min-w-0 items-center gap-3 px-3 py-2.5 transition-colors duration-[var(--ds-dur-fast)] hover:bg-subtle active:bg-subtle ${className ?? ""}`}>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-md bg-primary-wash text-primary-text"><Icon className="size-4" aria-hidden /></span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-fg">{title}</span>
        {subtitle && <span className="block truncate text-xs text-fg-muted">{subtitle}</span>}
      </span>
      {chevron && <ChevronRight className="size-4 shrink-0 text-fg-subtle" aria-hidden />}
    </Link>
  )
}

/** A submission: the form, where its request is now (status + current step), when. Opens the process view. */
export function SubmissionRow({ s }: { s: MySubmission }) {
  const stage = [...new Set(s.stages.map((x) => x.name))].join(", ")
  const withWho = s.stages.flatMap((x) => x.assignees.map((a) => a.name))
  const detail = stage ? `${stage}${withWho.length ? ` · with ${withWho.slice(0, 2).join(", ")}` : ""}` : s.process?.name ?? s.status_label
  const body = (
    <>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium text-fg">{s.form.name}</span>
        <span className="block truncate text-xs text-fg-muted">{detail}</span>
        <span className="mt-1 flex items-center gap-2 text-xs text-fg-muted">
          <ProgressPill status={s.status} />
          <time dateTime={s.submitted_at}>{formatRelative(s.submitted_at)}</time>
        </span>
      </span>
      {s.run_id && <ChevronRight className="size-4 shrink-0 text-fg-subtle" aria-hidden />}
    </>
  )
  const cls = "flex min-h-14 w-full min-w-0 items-center gap-3 px-3 py-2.5"
  return (
    <li data-forms-hub-submission={s.submission_id}>
      {s.run_id ? (
        <Link href={`/home/runs/${s.run_id}`} className={`${cls} transition-colors duration-[var(--ds-dur-fast)] hover:bg-subtle active:bg-subtle`} aria-label={`${s.form.name}: ${s.status_label}${stage ? `, at ${stage}` : ""}. Open the process view`}>
          {body}
        </Link>
      ) : (
        <div className={cls}>{body}</div>
      )}
    </li>
  )
}
