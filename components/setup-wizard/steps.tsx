'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useState, useTransition } from 'react'
import { ArrowRight, CheckCircle2, CircleAlert, CircleDashed, CircleX, ExternalLink, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Field } from '@/components/ui/field'
import { InlineNotice } from '@/components/ui/inline-notice'
import { cn } from '@/lib/utils'
import { toUrlSlug } from '@/lib/utils/slug'
import { setupWizardOrganisation, setupWizardStep } from '@/app/actions/setup-wizard'
import { configureProcessingSettings } from '@/app/actions/processing'
import { saveLimit } from '@/app/actions/limits'
import { SegmentedControl } from '@/components/ui/segmented-control'
import type { CheckStatus } from '@/lib/admin/doctor'
import type { WizardPageData } from '@/lib/setup/wizard-data'
import { AreaActions } from '@/components/settings/area-actions'
import { AreaActionNotes } from '@/components/settings/infrastructure-actions'
import { AddonUpsellCard } from '@/components/settings/addon-upsell-card'
import { StepFooter, stepHref } from './setup-wizard'

const HEALTH: Record<CheckStatus, { label: string; icon: React.ReactNode; cls: string }> = {
  ok: { label: 'Working', icon: <CheckCircle2 className="size-4" aria-hidden />, cls: 'text-success' },
  warn: { label: 'Needs a look', icon: <CircleAlert className="size-4" aria-hidden />, cls: 'text-warning' },
  fail: { label: 'Not working', icon: <CircleX className="size-4" aria-hidden />, cls: 'text-danger' },
  skip: { label: 'Not checked', icon: <CircleDashed className="size-4" aria-hidden />, cls: 'text-fg-muted' },
}

export function HealthBadge({ status }: { status: CheckStatus }) {
  const h = HEALTH[status]
  return <span className={cn('inline-flex items-center gap-1 text-xs font-medium', h.cls)} data-health={status}>{h.icon}{h.label}</span>
}

// ── Step 2: organisation ────────────────────────────────────────────────────

export function OrganisationStep({ data }: { data: WizardPageData }) {
  const router = useRouter()
  const org = data.organisation
  const [values, setValues] = useState({ name: org?.name ?? '', slug: org?.slug ?? '', contactName: org?.contactName ?? '', contactEmail: org?.contactEmail ?? data.viewerEmail })
  const [error, setError] = useState<string | null>(null)
  const [pending, start] = useTransition()
  const set = (k: keyof typeof values) => (e: React.ChangeEvent<HTMLInputElement>) => setValues((v) => ({ ...v, [k]: k === 'slug' ? e.target.value.toLowerCase() : e.target.value }))
  const save = () => start(async () => {
    setError(null)
    const res = await setupWizardOrganisation(values)
    if (!res.ok) { setError(res.error); return }
    router.push(stepHref('services'))
  })
  const tone = data.address.status === 'ok' ? 'success' : data.address.status === 'warn' ? 'warning' : 'danger'
  return (
    <>
      {!org && <InlineNotice tone="warning" message="Your account isn't in an organisation yet, so there's nothing to name here. Skip this step." />}
      {org && (
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Organisation name">
            <Input id="wiz-org-name" value={values.name} onChange={(e) => { const name = e.target.value; setValues((v) => ({ ...v, name, slug: v.slug === toUrlSlug(v.name, 40) ? toUrlSlug(name, 40) : v.slug })) }} maxLength={120} />
          </Field>
          <Field label="Sign-in name" description="People type this as the Organisation when they sign in.">
            <Input id="wiz-org-slug" value={values.slug} onChange={set('slug')} className="font-mono" maxLength={50} spellCheck={false} autoCapitalize="none" />
          </Field>
          <Field label="Contact name" optional>
            <Input id="wiz-org-contact" value={values.contactName} onChange={set('contactName')} maxLength={120} />
          </Field>
          <Field label="Contact email" optional>
            <Input id="wiz-org-contact-email" type="email" value={values.contactEmail} onChange={set('contactEmail')} />
          </Field>
        </div>
      )}
      <div className="space-y-2">
        <h3 className="text-sm font-semibold text-fg">Web address</h3>
        <InlineNotice tone={tone} title={data.address.configured ? `APP_URL: ${data.address.configured}` : 'APP_URL is not set'} message={<ul className="list-disc space-y-1 pl-4">{data.address.messages.map((m) => <li key={m}>{m}</li>)}</ul>} />
        <p className="text-xs text-fg-muted">APP_URL lives in the server&apos;s configuration file (the installer wrote it), because sign-in needs it before anything else loads. See <Link className="underline" href="/docs/self-hosting/setup-wizard">Setup wizard</Link> in the docs for how to change it.</p>
      </div>
      <ProxyQuestion proxy={data.proxy} />
      {error && <InlineNotice tone="danger" message={error} />}
      <StepFooter step="organisation" primary={org ? <Button disabled={pending || !values.name.trim() || !values.slug.trim()} loading={pending} trailingIcon={<ArrowRight />} onClick={save}>Save and continue</Button> : undefined} />
    </>
  )
}

// ── Step 2: reverse proxy (client addresses for per-IP limits) ──────────────

type ProxyChoice = '0' | '1' | '2'

const PROXY_OPTIONS: ReadonlyArray<{ value: ProxyChoice; text: string }> = [
  { value: '0', text: 'No, reached directly' },
  { value: '1', text: 'Yes, one' },
  { value: '2', text: 'Two (CDN + proxy)' },
]

/** "Is UserTasks behind a reverse proxy or load balancer?" → instance limit api.trusted_proxy_hops (lib/client-ip.ts). */
function ProxyQuestion({ proxy }: { proxy: WizardPageData['proxy'] }) {
  const router = useRouter()
  const current = String(Math.min(2, Math.max(0, proxy.hops))) as ProxyChoice
  const [choice, setChoice] = useState<ProxyChoice>(current)
  const [message, setMessage] = useState<{ tone: 'success' | 'danger'; text: string } | null>(null)
  const [pending, start] = useTransition()
  const save = () => start(async () => {
    setMessage(null)
    const res = await saveLimit({ key: 'api.trusted_proxy_hops', value: Number(choice), reason: 'Setup wizard: reverse proxy in front' })
    if (!res.ok) { setMessage({ tone: 'danger', text: res.error }); return }
    setMessage({ tone: 'success', text: 'Saved. Every server picks it up within a few seconds.' })
    router.refresh()
  })
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold text-fg">Is UserTasks behind a reverse proxy or load balancer?</h3>
      <p className="text-xs text-fg-muted">
        nginx, Caddy, Traefik, IIS or a cloud load balancer in front of the app. Per-IP sign-in and API limits use the address it reports;
        with nothing in front, forwarded headers are ignored so nobody can pick their own address.
      </p>
      {proxy.forwardedSeen && proxy.hops === 0 && (
        <InlineNotice tone="warning" message="This page came through a proxy (it added X-Forwarded-For). If that proxy is yours, choose Yes: otherwise everyone shares its address for rate limits." />
      )}
      <div className="flex flex-wrap items-center gap-3">
        <SegmentedControl aria-label="Reverse proxies in front" size="sm" options={PROXY_OPTIONS} value={choice} onValueChange={setChoice} />
        <Button size="sm" variant="secondary" disabled={pending || choice === current} loading={pending} onClick={save}>Save</Button>
      </div>
      {message && <InlineNotice tone={message.tone} message={message.text} />}
    </div>
  )
}

// ── Step 3: services ────────────────────────────────────────────────────────

export function ServicesStep({ data }: { data: WizardPageData }) {
  const s = data.services
  if (!s) return <StepFooter step="services" />
  const counts = { ok: 0, warn: 0, fail: 0, skip: 0 } as Record<CheckStatus, number>
  for (const a of s.areas) counts[a.health]++
  // Without the add-on, Change… leads to its card: the "Moving off Supabase" section when a service runs on Supabase, else the card on its own.
  const onSupabase = s.areas.some((a) => a.onSupabase)
  const upsellAnchor = onSupabase ? '#move-off-supabase' : '#infrastructure-addon'
  const summary = counts.fail ? `${counts.fail} service${counts.fail === 1 ? ' is' : 's are'} not working.` : counts.warn ? `Everything works; ${counts.warn} could use a look.` : 'Everything is working.'
  return (
    <>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className={cn('font-medium', counts.fail ? 'text-danger' : counts.warn ? 'text-warning' : 'text-success')} data-testid="services-summary">{summary}</span>
        <span className="text-xs text-fg-muted">Checked {new Date(s.checkedAt).toLocaleString()}</span>
        <Link href={stepHref('services', '&refresh=1')} className="inline-flex items-center gap-1 text-xs text-fg-muted underline"><RefreshCw className="size-3" aria-hidden /> Check again</Link>
      </div>
      {!s.gate.enabled && <InlineNotice tone="warning" message={s.gate.reason ?? 'Changes from this page are turned off on this server.'} />}
      <p className="text-sm text-fg-muted">
        Every service below is checked. <strong>Settings</strong> on Email and Sign-in edits them here (free);{' '}
        {s.addon.cloud && s.addon.state !== 'ready'
          ? <>the other services are shown read-only (the Infrastructure add-on is for self-hosted installs).</>
          : <><strong>Change…</strong> moves a service to another provider with the Infrastructure add-on (a connection test and a review before anything is saved).</>}{' '}
        Passwords and keys you type are stored encrypted and never shown again.
      </p>
      <ul className="grid gap-2">
        {s.areas.map((a) => (
          <li key={a.area} className="rounded-lg border border-border p-3" aria-label={a.label} data-area={a.area}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-fg">{a.label}</span>
              <span className="text-sm text-fg-muted">{a.providerLabel}</span>
              {a.onSupabase && <span className="rounded-full bg-subtle px-2 py-0.5 text-xs text-fg-muted">Supabase</span>}
              <span className="ml-auto flex items-center gap-2">
                <HealthBadge status={a.health} />
                <AreaActions area={a.area} label={a.label} provider={a.provider} actions={a.actions} addon={s.addon} upsellAnchor={upsellAnchor} />
              </span>
            </div>
            <p className="mt-0.5 text-xs text-fg-muted">{a.what}{a.source === 'env' ? ' Set in the server environment.' : ''}</p>
            <AreaActionNotes area={a.area} actions={a.actions} changeHidden={s.addon.cloud && s.addon.state !== 'ready'} />
            {a.checks.some((c) => c.status === 'fail' || c.status === 'warn') && (
              <ul className="mt-2 space-y-0.5 text-xs">
                {a.checks.filter((c) => c.status === 'fail' || c.status === 'warn').map((c) => (
                  <li key={c.name} className={c.status === 'fail' ? 'text-danger' : 'text-warning'}>{c.name}: {c.detail}</li>
                ))}
              </ul>
            )}
            {a.checks.length > 0 && (
              <details className="mt-1 text-xs text-fg-muted">
                <summary className="cursor-pointer">All checks</summary>
                <ul className="mt-1 space-y-0.5">{a.checks.map((c) => <li key={c.name}><span className="font-medium">{c.status.toUpperCase()}</span> {c.name}: {c.detail}</li>)}</ul>
              </details>
            )}
          </li>
        ))}
      </ul>
      {onSupabase
        ? <SupabaseMoves addon={s.addon} />
        : s.addon.state !== 'ready' && !s.addon.cloud && <AddonUpsellCard kind="infrastructure" id="infrastructure-addon" state={s.addon.state === 'unlicensed' ? 'unlicensed' : 'missing'} reason={s.addon.reason} compact />}
      {s.processing && <ProcessingSection processing={s.processing} />}
      <StepFooter step="services" />
    </>
  )
}

/**
 * "Moving off Supabase (optional)": the Infrastructure add-on. With it
 * licensed, its page walks through the moves (one service at a time, backups,
 * rollback); without it, the add-on card says what it does and how to get it.
 * Staying on Supabase needs nothing.
 */
function SupabaseMoves({ addon }: { addon: NonNullable<WizardPageData['services']>['addon'] }) {
  return (
    <section aria-labelledby="move-off-supabase-title" id="move-off-supabase" className="space-y-3 rounded-lg border border-border bg-subtle p-4 scroll-mt-24">
      <h3 id="move-off-supabase-title" className="text-sm font-semibold text-fg">Moving off Supabase (optional)</h3>
      <p className="text-xs text-fg-muted">
        The services that run on Supabase keep running there, with nothing else to set up. Moving the files, live updates, secret store,
        sign-in or database to your own infrastructure — one service at a time, copying your data with a backup and rollback — is
        part of the Infrastructure add-on.
      </p>
      {addon.state === 'ready' && addon.href
        ? <Link href={`${addon.href}?section=move-off-supabase`} className="inline-flex items-center gap-1 text-sm underline"><ArrowRight className="size-3.5" aria-hidden /> Plan the move off Supabase</Link>
        : <AddonUpsellCard kind="infrastructure" state={addon.state === 'unlicensed' ? 'unlicensed' : 'missing'} reason={addon.reason} compact />}
    </section>
  )
}

/**
 * "Processing (optional)": where workflow, agent and media work runs. With
 * the Processing add-on licensed: the mode switch (separate workers once one
 * reports) and how to start a worker; without it, the add-on card. The same
 * switch is on Settings → Infrastructure → Processing.
 */
function ProcessingSection({ processing }: { processing: NonNullable<NonNullable<WizardPageData['services']>['processing']> }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const { addon, settings } = processing
  const change = (mode: 'web' | 'workers') => start(async () => {
    setError(null)
    const result = await configureProcessingSettings({ mode })
    if (!result.ok) setError(result.error)
    else router.refresh()
  })
  const workers = settings?.mode === 'workers'
  return (
    <section aria-labelledby="processing-title" id="processing" className="space-y-3 rounded-lg border border-border bg-subtle p-4 scroll-mt-24" data-wizard-processing={addon.state}>
      <h3 id="processing-title" className="text-sm font-semibold text-fg">Processing (optional)</h3>
      <p className="text-xs text-fg-muted">
        The web app runs workflow, agent and media work itself, which suits most installs. Separate processing workers take that work
        off the web app and scale on their own — part of the Processing add-on.
      </p>
      {addon.state === 'ready' && settings ? (
        <div className="space-y-2 text-sm">
          {addon.reason && <InlineNotice tone="warning" message={addon.reason} />}
          <p data-testid="processing-mode">
            Now: <strong>{workers ? 'separate workers' : 'in the web app'}</strong> · {processing.workersOnline} worker{processing.workersOnline === 1 ? '' : 's'} online
          </p>
          {!workers && processing.workersOnline === 0 && (
            <p className="text-xs text-fg-muted">Start a worker first: <code>node worker.cjs --processor</code> (Docker Compose: the processing profile; Kubernetes: the processing chart). It appears here within a few seconds.</p>
          )}
          {settings.locked.mode
            ? <p className="text-xs text-fg-muted">Set by PROCESSING_MODE in the server environment.</p>
            : workers
              ? <Button size="sm" variant="secondary" loading={pending} onClick={() => change('web')}>Process in the web app</Button>
              : <Button size="sm" loading={pending} disabled={processing.workersOnline === 0} onClick={() => change('workers')}>Use separate workers</Button>}
          {error && <InlineNotice tone="danger" message={error} />}
          <Link href="/settings/infrastructure" className="inline-flex items-center gap-1 text-xs underline"><ArrowRight className="size-3" aria-hidden /> Workers, queue health and test runs: Settings → Infrastructure → Processing</Link>
        </div>
      ) : (
        <AddonUpsellCard kind="processing" state={addon.state === 'unlicensed' ? 'unlicensed' : 'missing'} reason={addon.reason} compact />
      )}
    </section>
  )
}

// ── Step 7: done ────────────────────────────────────────────────────────────

export function DoneStep({ data }: { data: WizardPageData }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const skipped = Object.entries(data.progress.steps).filter(([, v]) => v === 'skipped').map(([k]) => k)
  const finish = () => start(async () => {
    await setupWizardStep('done', 'done')
    router.push('/home')
  })
  const links = [
    { href: '/home', label: 'Go to your home page' },
    { href: '/settings/infrastructure', label: 'Settings → Infrastructure: services and health' },
    { href: '/team', label: 'Your team' },
    { href: '/docs/self-hosting', label: 'Self-hosting guide: backups and upgrades' },
  ]
  return (
    <>
      {data.services && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold text-fg">Health</h3>
          <ul className="grid gap-1 sm:grid-cols-3">
            {data.services.areas.map((a) => (
              <li key={a.area} className="flex items-center justify-between gap-2 rounded-md border border-border px-2 py-1.5 text-sm">
                <span>{a.label}</span><HealthBadge status={a.health} />
              </li>
            ))}
          </ul>
        </div>
      )}
      {skipped.length > 0 && (
        <InlineNotice tone="info" message={<>You skipped: {skipped.map((id, i) => <span key={id}>{i ? ', ' : ''}<Link className="underline" href={stepHref(id as never)}>{id.replace('-', ' ')}</Link></span>)}. Come back to Settings → Setup wizard whenever you like.</>} />
      )}
      <ul className="space-y-1 text-sm">
        {links.map((l) => <li key={l.href}><Link href={l.href} className="inline-flex items-center gap-1 text-primary-text hover:underline"><ExternalLink className="size-3.5" aria-hidden />{l.label}</Link></li>)}
      </ul>
      <p className="text-sm text-fg-muted">Before you rely on it: set up backups of the database{data.services?.areas.find((a) => a.area === 'storage')?.provider === 'local' ? ' and the files folder' : ''}, and keep the configuration file safe (it holds the encryption key).</p>
      <StepFooter step="done" canSkip={false} primary={<Button loading={pending} onClick={finish}>Finish</Button>} />
    </>
  )
}
