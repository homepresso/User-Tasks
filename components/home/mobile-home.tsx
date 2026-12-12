"use client"

import Link from "next/link"
import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { ArrowRight, CheckSquare, ClipboardList, Clock, Eye, FileText, Save } from "lucide-react"
import { Skeleton } from "@/components/ui/skeleton"
import { EmptyState } from "@/components/ui/empty-state"
import { InlineNotice } from "@/components/ui/inline-notice"
import { PriorityBadge } from "@/components/ui/priority-badge"
import { Tooltip } from "@/components/ui/tooltip"
import { MobileTaskCard } from "@/components/tasks/mobile-task-card"
import { QueuedTaskActions, TaskListStatus } from "@/components/tasks/queued-task-actions"
import { useAvailableFormsState } from "@/components/layout/available-forms-menu"
import { useFormDrafts } from "@/components/home/favorite-forms-section"
import { useFavoriteForms } from "@/components/home/favorite-star"
import { SubmissionRow } from "@/components/forms/forms-hub"
import { AppIconTile } from "@/components/apps/app-icon"
import { appHref, useMyApps, useRecentApps } from "@/components/apps/use-apps"
import { withRecentFirst } from "@/lib/apps/access"
import { usePermissions } from "@/lib/permissions-context"
import { useDashboardAuth } from "@/lib/dashboard-auth-context"
import { serverQuery } from "@/lib/server-read"
import { formAppPath, formHref } from "@/lib/forms/form-paths"
import { formatAbsolute, formatRelative } from "@/lib/format/date"
import { mobileTaskCard, needsYouHeadline } from "@/lib/mobile/task-card"
import { openableDrafts } from "@/lib/mobile/forms-hub"
import { showsUnread } from "@/lib/tasks/unread"
import { getGreeting, cn } from "@/lib/utils"
import type { HomeTask, MySubmission, TaskMetrics, FollowMetrics } from "@/lib/services/home"
import { HOME_QUERY_KEY } from "./shared"
import { OutOfOfficeBanner } from "@/components/out-of-office/out-of-office-button"
import { MobileReportWidgets } from "./mobile-report-widgets"

const UP_NEXT = 5

/**
 * Home on a phone (< md): what needs me, then what I can start, then where
 * my requests are. One column, no activity charts or grid editing (those stay
 * on the desktop grid, components/home/home-dashboard.tsx); report widgets
 * show in their own section and are arranged from their ⋮ menus. Reads are the desktop
 * Home's own (same query keys, so the cache is shared) and every one is
 * scoped to the person server-side.
 */
export function MobileHome() {
  const { can } = usePermissions()
  return (
    <div className="space-y-6" data-home data-mobile-home>
      <Greeting />
      {can("tasks.view_own") && <OutOfOfficeBanner />}
      {can("tasks.view_own") && <UpNext />}
      {/* Report widgets (mine and the workspace's), in the desktop grid's order; arranged from their ⋮ menus. */}
      <MobileReportWidgets />
      {can("forms.submit") && <StartSomething />}
      <YourApps />
      {can("forms.submit") && <MyRequests />}
      <FollowingLink />
    </div>
  )
}

function Greeting() {
  const { profile } = useDashboardAuth()
  const { can } = usePermissions()
  const [now] = useState(() => new Date())
  const metrics = useQuery({
    queryKey: [...HOME_QUERY_KEY, "metrics", "tasks"],
    queryFn: () => serverQuery("home.taskMetrics") as Promise<TaskMetrics>,
    enabled: can("tasks.view_own"),
    staleTime: 30_000,
  })
  const first = String(profile?.display_name ?? "").trim().split(/\s+/)[0]
  const today = new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long" }).format(now)
  const m = metrics.data
  return (
    <header>
      <h1 className="text-title text-fg" data-home-greeting>{first ? `${getGreeting()}, ${first}` : getGreeting()}</h1>
      <p className="mt-0.5 text-ui text-fg-muted">
        {today}
        {m && (
          <>
            {" · "}
            <span className={cn(m.overdue > 0 && "font-medium text-danger")} data-home-headline>{needsYouHeadline(m.open, m.overdue, m.queue)}</span>
          </>
        )}
      </p>
    </header>
  )
}

function SectionHeader({ id, title, href, linkLabel }: { id: string; title: string; href?: string; linkLabel?: string }) {
  return (
    <div className="mb-2 flex items-center justify-between gap-3">
      <h2 id={id} className="text-base font-semibold text-fg">{title}</h2>
      {href && (
        <Link href={href} className="-mr-2 inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-ui font-medium text-primary-text active:bg-subtle">
          {linkLabel ?? "See all"} <ArrowRight className="size-3.5" aria-hidden />
        </Link>
      )}
    </div>
  )
}

/* ── Up next: my open tasks (awaiting my acceptance included), soonest due first ── */

function UpNext() {
  const [notice, setNotice] = useState<string | null>(null)
  const args = { limit: UP_NEXT, offset: 0, includePending: true }
  const { data, isPending, isError } = useQuery({
    queryKey: [...HOME_QUERY_KEY, "home.myTasks", args],
    queryFn: async () => (await serverQuery("home.myTasks", args as never)) as unknown as { tasks: HomeTask[]; total: number },
    staleTime: 15_000,
  })
  const total = data?.total ?? 0
  return (
    <section aria-labelledby="home-up-next" data-home-up-next>
      <SectionHeader id="home-up-next" title="Up next" href="/tasks" linkLabel={total > UP_NEXT ? `All ${total}` : "My tasks"} />
      {notice && <p role="status" className="mb-2 text-xs text-success">{notice}</p>}
      {isPending ? (
        <div className="space-y-2" aria-busy="true" aria-label="Loading your tasks">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-[72px] rounded-lg" />)}</div>
      ) : isError ? (
        <InlineNotice tone="danger" message="Your tasks couldn’t be loaded." />
      ) : !data?.tasks.length ? (
        <div className="rounded-lg border border-border bg-panel">
          <EmptyState size="sm" headingLevel={3} icon={CheckSquare} title="You’re all caught up" description="Nothing is assigned to you right now." />
        </div>
      ) : (
        <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border bg-panel">
          {data.tasks.map((t) => <UpNextCard key={t.id} task={t} onNotice={setNotice} />)}
        </ul>
      )}
    </section>
  )
}

function UpNextCard({ task, onNotice }: { task: HomeTask; onNotice: (message: string) => void }) {
  const model = mobileTaskCard(task)
  return (
    <MobileTaskCard
      href={`/tasks/${task.id}`}
      title={task.title}
      unread={showsUnread(task)}
      meta={model.context}
      tags={task.tags}
      status={task.action ? <TaskListStatus status={task.status} action={task.action} /> : null}
      priority={task.priority && task.priority !== "none" ? <PriorityBadge priority={task.priority} /> : null}
      due={task.due_date ? <Due at={task.due_date} tone={model.due} /> : null}
      footer={task.action ? <QueuedTaskActions task={task} action={task.action} onDone={onNotice} /> : undefined}
      data-home-task={task.id}
    />
  )
}

/** "Tomorrow" → "tomorrow" mid-sentence ("Due tomorrow"). */
const lower = (text: string) => text.replace(/^(Today|Tomorrow|Yesterday|Just now)/, (w) => w.toLowerCase())

function Due({ at, tone }: { at: string; tone: ReturnType<typeof mobileTaskCard>["due"] }) {
  return (
    <Tooltip content={formatAbsolute(at)}>
      <span className={cn("num inline-flex items-center gap-1 whitespace-nowrap font-medium", tone === "overdue" ? "text-danger" : tone === "soon" ? "text-fg" : "text-fg-muted")}>
        {tone === "overdue" && <Clock className="size-3.5" aria-hidden />}
        {tone === "overdue" ? `Overdue · ${lower(formatRelative(at))}` : `Due ${lower(formatRelative(at))}`}
      </span>
    </Tooltip>
  )
}

/* ── Start something: drafts, favourite forms, then other forms ─────── */

function StartSomething() {
  const { drafts: allDrafts } = useFormDrafts()
  const { forms: openable, loading } = useAvailableFormsState()
  const drafts = loading ? [] : openableDrafts(allDrafts, openable)
  const favorites = useFavoriteForms()
  const favIds = new Set(favorites.forms.map((f) => f.id))
  // Favourites first (openable already pins them), then the rest, six in all.
  const forms = openable.slice(0, 6)
  if (!loading && !forms.length && !drafts.length) return null
  return (
    <section aria-labelledby="home-start" data-home-start>
      <SectionHeader id="home-start" title="Start something" href="/fill" linkLabel="All forms" />
      {loading ? (
        <Skeleton className="h-[72px] rounded-lg" />
      ) : (
        <ul className="-mx-4 flex snap-x scroll-px-4 gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none]" aria-label="Forms">
          {drafts.slice(0, 3).map((d) => (
            <li key={`draft-${d.form_id}`} className="snap-start">
              <FormTile href={formAppPath(d.form_id)} title={d.form_name} detail={`Draft · ${formatRelative(d.updated_at)}`} icon={Save} />
            </li>
          ))}
          {forms.map((f) => (
            <li key={f.id} className="snap-start">
              <FormTile href={formHref(f)} title={f.name} detail={favIds.has(f.id) ? "Favourite" : f.description ?? "Form"} icon={FileText} />
            </li>
          ))}
          <li className="snap-start">
            <Link href="/fill" className="flex h-[88px] w-28 flex-col items-center justify-center gap-1 rounded-lg border border-dashed border-border text-ui font-medium text-primary-text active:bg-subtle">
              <ClipboardList className="size-5" aria-hidden /> All forms
            </Link>
          </li>
        </ul>
      )}
    </section>
  )
}

function FormTile({ href, title, detail, icon: Icon }: { href: string; title: string; detail: string; icon: typeof FileText }) {
  return (
    <Link href={href} className="flex h-[88px] w-44 flex-col justify-between rounded-lg border border-border bg-panel p-3 shadow-elev-1 transition-colors duration-[var(--ds-dur-fast)] active:bg-subtle">
      <span className="flex size-7 items-center justify-center rounded-md bg-primary-wash text-primary-text"><Icon className="size-4" aria-hidden /></span>
      <span className="min-w-0">
        <span className="block truncate text-ui font-medium text-fg">{title}</span>
        <span className="block truncate text-xs text-fg-muted">{detail}</span>
      </span>
    </Link>
  )
}

/* ── Your apps: recently opened first, up to four ───────────────────── */

function YourApps() {
  const { apps } = useMyApps()
  const [recent] = useRecentApps()
  const { recent: recentApps, rest } = withRecentFirst(apps, recent)
  const shown = [...recentApps, ...rest].slice(0, 4)
  if (!shown.length) return null
  return (
    <section aria-labelledby="home-apps" data-home-apps>
      <SectionHeader id="home-apps" title="Your apps" href="/apps" linkLabel={apps.length > shown.length ? `All ${apps.length}` : "Apps"} />
      <ul className="grid grid-cols-2 gap-2">
        {shown.map((a) => (
          <li key={a.id}>
            <Link href={appHref(a)} className="flex min-h-14 items-center gap-2.5 rounded-lg border border-border bg-panel p-2.5 active:bg-subtle" data-home-app={a.slug}>
              <AppIconTile icon={a.icon} color={a.color} size="sm" />
              <span className="min-w-0 truncate text-ui font-medium text-fg">{a.name}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}

/* ── My requests: my latest submissions and where each one is now ───── */

function MyRequests() {
  const args = { limit: 3, offset: 0, status: "all" }
  const { data, isPending } = useQuery({
    queryKey: [...HOME_QUERY_KEY, "home.submissions", args],
    queryFn: async () => (await serverQuery("home.submissions", args as never)) as unknown as { submissions: MySubmission[]; total: number },
    staleTime: 15_000,
  })
  if (!isPending && !data?.submissions.length) return null
  return (
    <section aria-labelledby="home-requests" data-home-requests>
      <SectionHeader id="home-requests" title="My requests" href="/fill#forms-submissions" linkLabel={(data?.total ?? 0) > 3 ? `All ${data?.total}` : "Forms"} />
      {isPending ? (
        <Skeleton className="h-16 rounded-lg" />
      ) : (
        <ul className="divide-y divide-border-subtle overflow-hidden rounded-lg border border-border bg-panel">
          {data!.submissions.map((s) => <SubmissionRow key={s.submission_id} s={s} />)}
        </ul>
      )}
    </section>
  )
}

/* ── Following: a link to the tracker when I follow something ───────── */

function FollowingLink() {
  const { data } = useQuery({
    queryKey: [...HOME_QUERY_KEY, "metrics", "following"],
    queryFn: () => serverQuery("home.followMetrics") as Promise<FollowMetrics>,
    staleTime: 30_000,
  })
  if (!data?.active) return null
  return (
    <Link href="/tasks/assigned" className="flex min-h-14 items-center gap-3 rounded-lg border border-border bg-panel px-3 py-2.5 active:bg-subtle" data-home-following>
      <span className="flex size-9 items-center justify-center rounded-md bg-subtle text-fg-muted"><Eye className="size-4" aria-hidden /></span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-medium text-fg">Following {data.active} {data.active === 1 ? "process" : "processes"}</span>
        <span className="block text-xs text-fg-muted">{data.updated_today ? `${data.updated_today} updated today` : "Open the task tracker"}</span>
      </span>
      <ArrowRight className="size-4 text-fg-subtle" aria-hidden />
    </Link>
  )
}

