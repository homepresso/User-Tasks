'use client'

import { useMemo, useState } from 'react'
import Link from 'next/link'
import { ArrowLeft, BookOpen, Building2, History, Lock, Pencil, RotateCcw, Save, TriangleAlert, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input, SearchInput } from '@/components/ui/input'
import { InlineNotice } from '@/components/ui/inline-notice'
import { TableScroll } from '@/components/ui/table'
import { useSubmitGuard } from '@/hooks/use-submit-guard'
import { findLimitWorkspaces, loadLimits, resetLimit, saveLimit } from '@/app/actions/limits'
import { formatLimitValue, LIMIT_CATEGORIES, LIMIT_CATEGORY_LABELS, unitLabel, type LimitCategory } from '@/lib/limits/registry'
import type { LimitHistoryEntry, LimitOverrideRow, LimitView } from '@/lib/limits/admin'

/**
 * Settings → Limits (instance admins). Lists every limit by category with
 * search; edits validate against the safe range here and again on the
 * server (app/actions/limits.ts → lib/limits/admin). With a workspace
 * picked, values show as they apply to that workspace and edits of
 * per-workspace limits set its override.
 */

interface Data { limits: LimitView[]; overrides: LimitOverrideRow[]; history: LimitHistoryEntry[] }
interface Workspace { id: string; name: string; slug: string | null }

const SOURCE: Record<string, { label: string; title: string }> = {
  pinned: { label: 'Pinned', title: 'Pinned by LIMITS_PINNED: set in the app environment' },
  workspace: { label: 'Workspace override', title: 'Set for this workspace by an instance admin' },
  instance: { label: 'Instance setting', title: 'Set here (or with usertasks-admin limits set)' },
  env: { label: 'Environment', title: 'From the environment variable' },
  default: { label: 'Default', title: 'The built-in default' },
}

const ACTION_LABELS: Record<string, string> = {
  'limits.set': 'Set', 'limits.reset': 'Reset', 'limits.workspace_set': 'Workspace override', 'limits.workspace_reset': 'Override removed',
}

function display(view: Pick<LimitView, 'unit'>, value: number | null): string {
  return value === null ? '—' : formatLimitValue(view, value)
}

/** Client-side check before the server's: a number in [min, max], whole unless fractional (MB, days of queue retention). */
function draftError(view: LimitView, raw: string): string | null {
  if (raw.trim() === '') return 'Enter a value'
  const n = Number(raw.trim().replace(/_/g, ''))
  if (!Number.isFinite(n)) return 'Enter a number'
  if (!view.fractional && !Number.isInteger(n)) return 'Enter a whole number'
  if (n < view.min || n > view.max) return `From ${display(view, view.min)} to ${display(view, view.max)}`
  return null
}

function draftWarnings(view: LimitView, raw: string, vercel: boolean, platformMax: number | null): string[] {
  const n = Number(raw.trim().replace(/_/g, ''))
  if (!Number.isFinite(n)) return []
  const out: string[] = []
  if (vercel && platformMax !== null && n > platformMax && view.platform_note) out.push(`Above what this deployment platform allows: ${view.platform_note}`)
  if (view.max > view.min && n >= view.min + (view.max - view.min) * 0.9 && n > view.default) out.push(`Near the safety ceiling: ${view.ceiling}`)
  return out
}

function Pill({ children, title, tone = 'muted' }: { children: React.ReactNode; title?: string; tone?: 'muted' | 'accent' | 'warn' }) {
  const styles = {
    muted: { color: 'var(--theme-muted-text)', backgroundColor: 'var(--theme-surface-border)' },
    accent: { color: 'var(--status-progress)', backgroundColor: 'var(--status-progress-bg)' },
    warn: { color: 'var(--status-blocked)', backgroundColor: 'var(--status-blocked-bg)' },
  }[tone]
  return <span title={title} className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap" style={styles}>{children}</span>
}

export function LimitsSettings({ initial, vercel }: { initial: Data; vercel: boolean }) {
  const [data, setData] = useState<Data>(initial)
  const [workspace, setWorkspace] = useState<Workspace | null>(null)
  const [q, setQ] = useState('')
  const [category, setCategory] = useState<LimitCategory | 'all'>('all')
  const [editing, setEditing] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const muted = { color: 'var(--theme-muted-text)' }
  const card = { backgroundColor: 'var(--theme-card-bg)', borderColor: 'var(--theme-surface-border)' }

  const reload = async (ws: Workspace | null) => {
    const res = await loadLimits(ws?.id ?? null)
    if (!res.ok) { setError(res.error); return }
    setError(null)
    setData({ limits: res.limits, overrides: res.overrides, history: res.history })
  }

  const visible = useMemo(() => {
    const text = q.trim().toLowerCase()
    return data.limits.filter((l) => (category === 'all' || l.category === category)
      && (!text || `${l.key} ${l.label} ${l.description} ${l.applies_to} ${l.env}`.toLowerCase().includes(text)))
  }, [data.limits, q, category])

  const groups = useMemo(() => LIMIT_CATEGORIES
    .map((c) => ({ category: c, items: visible.filter((l) => l.category === c) }))
    .filter((g) => g.items.length > 0), [visible])

  const changed = data.limits.filter((l) => l.source === 'instance' || l.source === 'workspace').length
  const warned = data.limits.filter((l) => l.warnings.length > 0).length

  return (
    <div className="space-y-6">
      <div>
        <Link href="/settings" className="inline-flex items-center gap-1 text-sm mb-2" style={muted}><ArrowLeft size={14} /> Settings</Link>
        <h1 className="text-2xl font-semibold">Limits</h1>
        <p className="text-sm mt-1 max-w-[72ch]" style={muted}>
          Every operational limit of this instance — upload sizes, import rows and cells, data table caps, workflow, agent and API limits — with
          its current value, default and safe range. Changes take effect without a redeploy, on every server within about 30 seconds, and are
          recorded in the instance admin audit trail. The safe range is a hard ceiling (memory, platform and database limits).
        </p>
        <p className="text-xs mt-2 max-w-[100ch]" style={muted}>
          Which value applies: a value pinned with <code>LIMITS_PINNED</code> → a workspace override → the instance setting here → the
          environment variable → the default. Also: <code>usertasks-admin limits</code> and <code>/api/v1/instance/limits</code>.{' '}
          <Link href="/docs/self-hosting/limits" className="inline-flex items-center gap-1 underline"><BookOpen size={12} /> Limits reference</Link>
        </p>
      </div>

      {error && <InlineNotice tone="danger" message={error} onDismiss={() => setError(null)} />}

      <WorkspacePicker workspace={workspace} onPick={async (ws) => { setWorkspace(ws); setEditing(null); await reload(ws) }} />

      <div className="flex flex-wrap items-center gap-2">
        <div className="w-full sm:w-72"><SearchInput value={q} onValueChange={setQ} placeholder="Search limits, keys, variables…" aria-label="Search limits" /></div>
        <select className="h-[var(--ds-control-h)] rounded-md border px-2 text-sm bg-transparent" style={{ borderColor: 'var(--theme-surface-border)' }}
          value={category} onChange={(e) => setCategory(e.target.value as LimitCategory | 'all')} aria-label="Category">
          <option value="all">All categories</option>
          {LIMIT_CATEGORIES.map((c) => <option key={c} value={c}>{LIMIT_CATEGORY_LABELS[c]}</option>)}
        </select>
        <span className="text-xs" style={muted}>
          {visible.length} of {data.limits.length} limits · {changed} changed{workspace ? ' for this workspace or instance' : ''}{warned ? ` · ${warned} with warnings` : ''}
        </span>
      </div>

      {groups.length === 0 && <p className="text-sm" style={muted}>No limit matches.</p>}

      {/* Wide screens: the categories side by side. */}
      <div className="grid items-start gap-6 2xl:grid-cols-2">
      {groups.map((group) => (
        <section key={group.category} className="rounded-xl border" style={card} aria-label={LIMIT_CATEGORY_LABELS[group.category]}>
          <h2 className="text-base font-semibold px-4 pt-3 pb-1">{LIMIT_CATEGORY_LABELS[group.category]}</h2>
          <ul className="divide-y" style={{ borderColor: 'var(--theme-surface-border)' }}>
            {group.items.map((limit) => (
              <LimitRow key={limit.key} limit={limit} workspace={workspace} vercel={vercel} editing={editing === limit.key}
                onEdit={() => setEditing(limit.key)} onCancel={() => setEditing(null)}
                onDone={async () => { setEditing(null); await reload(workspace) }} />
            ))}
          </ul>
        </section>
      ))}
      </div>

      <Overrides rows={data.overrides} workspace={workspace} />
      <HistoryTable rows={data.history} />
    </div>
  )
}

function WorkspacePicker({ workspace, onPick }: { workspace: Workspace | null; onPick: (ws: Workspace | null) => Promise<void> }) {
  const [text, setText] = useState('')
  const [results, setResults] = useState<Workspace[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const { pending, run } = useSubmitGuard()
  const muted = { color: 'var(--theme-muted-text)' }
  const search = () => run(async () => {
    const res = await findLimitWorkspaces(text)
    if (!res.ok) { setError(res.error); return }
    setError(null)
    setResults(res.workspaces)
  })
  return (
    <div className="rounded-xl border p-3 space-y-2" style={{ borderColor: 'var(--theme-surface-border)' }} aria-label="Workspace">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Building2 size={14} aria-hidden />
        {workspace ? (
          <>
            <span>Showing values for <strong>{workspace.name}</strong>{workspace.slug ? <span style={muted}> ({workspace.slug})</span> : null}. Editing a limit marked “per workspace” sets this workspace&apos;s override.</span>
            <Button size="sm" variant="ghost" leadingIcon={<X />} onClick={() => run(() => onPick(null))} disabled={pending}>Back to the instance</Button>
          </>
        ) : (
          <span style={muted}>Showing the instance-wide values. Pick a workspace to see or override the limits that can differ per workspace.</span>
        )}
      </div>
      <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); search() }}>
        <div className="w-full sm:w-72"><Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Workspace name, address or id" aria-label="Find a workspace" /></div>
        <Button type="submit" size="sm" variant="secondary" loading={pending}>Find workspace</Button>
      </form>
      {error && <p className="text-xs text-danger">{error}</p>}
      {results && (results.length === 0 ? <p className="text-xs" style={muted}>No workspace matches.</p> : (
        <ul className="flex flex-wrap gap-2">
          {results.map((ws) => (
            <li key={ws.id}>
              <Button size="sm" variant={workspace?.id === ws.id ? 'primary' : 'secondary'} onClick={() => run(async () => { setResults(null); await onPick(ws) })}>
                {ws.name}{ws.slug ? ` (${ws.slug})` : ''}
              </Button>
            </li>
          ))}
        </ul>
      ))}
    </div>
  )
}

function LimitRow({ limit, workspace, vercel, editing, onEdit, onCancel, onDone }: {
  limit: LimitView; workspace: Workspace | null; vercel: boolean; editing: boolean; onEdit: () => void; onCancel: () => void; onDone: () => Promise<void>
}) {
  const muted = { color: 'var(--theme-muted-text)' }
  const scopeWorkspace = workspace && limit.workspace_overridable ? workspace : null
  const editable = !limit.locked && (!workspace || limit.workspace_overridable)
  const source = SOURCE[limit.source] ?? { label: limit.source, title: '' }
  return (
    <li className="px-4 py-3" data-limit={limit.key}>
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <div className="min-w-0 flex-1 basis-72">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{limit.label}</span>
            <code className="text-xs" style={muted}>{limit.key}</code>
            {limit.workspace_overridable && <Pill title="An instance admin can override it for one workspace">per workspace</Pill>}
          </div>
          <p className="text-xs mt-0.5" style={muted}>{limit.description}</p>
          <p className="text-xs mt-0.5" style={muted}>
            Applies to: {limit.applies_to} · Default {limit.default_label} · Range {display(limit, limit.min)} – {display(limit, limit.max)} · <code>{limit.env}</code>
            {limit.env_value !== null ? ` = ${display(limit, limit.env_value)}` : ''}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="num text-sm font-semibold" data-testid="limit-value">{limit.value_label}</span>
          <Pill title={source.title} tone={limit.source === 'instance' || limit.source === 'workspace' ? 'accent' : 'muted'}>{source.label}</Pill>
          {limit.locked ? (
            <span title={limit.fixed ?? 'Pinned by LIMITS_PINNED in the app environment'} aria-label="Locked" className="inline-flex" style={muted}><Lock size={14} /></span>
          ) : editable && !editing ? (
            <Button size="sm" variant="ghost" leadingIcon={<Pencil />} onClick={onEdit} aria-label={`Change ${limit.label}`}>Change</Button>
          ) : null}
        </div>
      </div>
      {limit.fixed && <p className="text-xs mt-1" style={muted}><Lock size={11} className="inline mr-1" aria-hidden />Fixed: {limit.fixed}</p>}
      {!limit.fixed && limit.source === 'pinned' && <p className="text-xs mt-1" style={muted}><Lock size={11} className="inline mr-1" aria-hidden />Pinned by <code>LIMITS_PINNED</code>: change <code>{limit.env}</code> in the app environment.</p>}
      {limit.warnings.map((w) => (
        <p key={w} className="text-xs mt-1 flex items-start gap-1" style={{ color: 'var(--status-blocked)' }}><TriangleAlert size={12} className="mt-px shrink-0" aria-hidden />{w}</p>
      ))}
      {editing && <LimitEditor limit={limit} workspace={scopeWorkspace} vercel={vercel} onCancel={onCancel} onDone={onDone} />}
    </li>
  )
}

function LimitEditor({ limit, workspace, vercel, onCancel, onDone }: { limit: LimitView; workspace: Workspace | null; vercel: boolean; onCancel: () => void; onDone: () => Promise<void> }) {
  const current = workspace ? (limit.workspace_value ?? limit.value) : (limit.instance_value ?? limit.value)
  const [raw, setRaw] = useState(String(current))
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const { pending, run } = useSubmitGuard()
  const problem = draftError(limit, raw)
  const platformMax = vercel ? limit.platform_max : null
  const warnings = problem ? [] : draftWarnings(limit, raw, vercel, platformMax)
  const n = Number(raw.trim().replace(/_/g, ''))
  const hasStored = workspace ? limit.workspace_value !== null : limit.instance_value !== null
  const save = () => run(async () => {
    if (problem) return
    const res = await saveLimit({ key: limit.key, value: raw.trim(), reason: reason.trim() || undefined, workspaceId: workspace?.id ?? null })
    if (!res.ok) { setError(res.error); return }
    await onDone()
  })
  const reset = () => run(async () => {
    const res = await resetLimit({ key: limit.key, reason: reason.trim() || undefined, workspaceId: workspace?.id ?? null })
    if (!res.ok) { setError(res.error); return }
    await onDone()
  })
  const unit = unitLabel(limit.unit)
  return (
    <form className="mt-3 rounded-lg border p-3 space-y-2" style={{ borderColor: 'var(--theme-surface-border)' }} onSubmit={(e) => { e.preventDefault(); save() }} aria-label={`Change ${limit.label}`}>
      <p className="text-xs font-medium">{workspace ? `Override for ${workspace.name}` : 'Instance-wide value'}</p>
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-44"><Input value={raw} onChange={(e) => setRaw(e.target.value)} inputMode="decimal" aria-label={`${limit.label} (${unit || 'number'})`} aria-invalid={Boolean(problem)} /></div>
        <span className="text-xs" style={{ color: 'var(--theme-muted-text)' }}>{unit}{!problem && Number.isFinite(n) && limit.unit !== 'count' && limit.unit !== 'mb' ? ` = ${display(limit, n)}` : ''}</span>
        <div className="w-full sm:flex-1 sm:min-w-[14rem]"><Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (recorded in the audit trail)" aria-label="Reason" maxLength={1000} /></div>
      </div>
      {problem && <p className="text-xs text-danger">{problem}</p>}
      {warnings.map((w) => <p key={w} className="text-xs flex items-start gap-1" style={{ color: 'var(--status-blocked)' }}><TriangleAlert size={12} className="mt-px shrink-0" aria-hidden />{w}</p>)}
      <p className="text-xs" style={{ color: 'var(--theme-muted-text)' }}>If raised too far: {limit.risk}</p>
      {error && <p className="text-xs text-danger">{error}</p>}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" leadingIcon={<Save />} loading={pending} disabled={Boolean(problem)}>Save</Button>
        {hasStored && (
          <Button type="button" size="sm" variant="secondary" leadingIcon={<RotateCcw />} onClick={reset} disabled={pending}>
            {workspace ? 'Remove override' : 'Reset to default'}
          </Button>
        )}
        <Button type="button" size="sm" variant="ghost" onClick={onCancel} disabled={pending}>Cancel</Button>
      </div>
      {!workspace && hasStored && <p className="text-xs" style={{ color: 'var(--theme-muted-text)' }}>Reset removes the instance setting: {limit.env_value !== null ? `the environment value (${display(limit, limit.env_value)})` : `the default (${limit.default_label})`} applies again.</p>}
    </form>
  )
}

function Overrides({ rows, workspace }: { rows: LimitOverrideRow[]; workspace: Workspace | null }) {
  const muted = { color: 'var(--theme-muted-text)' }
  return (
    <section className="rounded-xl border p-4 space-y-2" style={{ backgroundColor: 'var(--theme-card-bg)', borderColor: 'var(--theme-surface-border)' }} aria-label="Workspace overrides">
      <h2 className="text-base font-semibold flex items-center gap-2"><Building2 size={16} aria-hidden /> Workspace overrides</h2>
      {rows.length === 0 ? <p className="text-xs" style={muted}>{workspace ? 'This workspace has no overrides: the instance values apply.' : 'No workspace has an override.'}</p> : (
        <TableScroll label="Workspace overrides">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs" style={muted}><th className="py-1 pr-3 font-medium">Workspace</th><th className="py-1 pr-3 font-medium">Limit</th><th className="py-1 pr-3 font-medium">Value</th><th className="py-1 font-medium">Updated</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.workspace_id}:${r.key}`} className="border-t" style={{ borderColor: 'var(--theme-surface-border)' }}>
                  <td className="py-1 pr-3">{r.workspace ?? r.workspace_id}</td>
                  <td className="py-1 pr-3"><code className="text-xs">{r.key}</code></td>
                  <td className="py-1 pr-3 num">{r.value.toLocaleString('en-US')}</td>
                  <td className="py-1 text-xs" style={muted}>{r.updated_at ? new Date(r.updated_at).toLocaleString() : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
    </section>
  )
}

function HistoryTable({ rows }: { rows: LimitHistoryEntry[] }) {
  const muted = { color: 'var(--theme-muted-text)' }
  return (
    <section className="rounded-xl border p-4 space-y-2" style={{ backgroundColor: 'var(--theme-card-bg)', borderColor: 'var(--theme-surface-border)' }} aria-label="Limit changes">
      <h2 className="text-base font-semibold flex items-center gap-2"><History size={16} aria-hidden /> Changes</h2>
      {rows.length === 0 ? <p className="text-xs" style={muted}>No limit has been changed yet.</p> : (
        <TableScroll label="Limit changes">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs" style={muted}>
              <th className="py-1 pr-3 font-medium">When</th><th className="py-1 pr-3 font-medium">Who</th><th className="py-1 pr-3 font-medium">Change</th>
              <th className="py-1 pr-3 font-medium">Limit</th><th className="py-1 pr-3 font-medium">Old → new</th><th className="py-1 font-medium">Reason</th>
            </tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t align-top" style={{ borderColor: 'var(--theme-surface-border)' }} data-outcome={r.outcome}>
                  <td className="py-1 pr-3 text-xs whitespace-nowrap" style={muted}>{new Date(r.created_at).toLocaleString()}</td>
                  <td className="py-1 pr-3 text-xs">{r.admin_email}<span style={muted}> · {r.via}</span></td>
                  <td className="py-1 pr-3 text-xs">{ACTION_LABELS[r.action] ?? r.action}{r.outcome !== 'ok' ? <span style={muted}> ({r.outcome})</span> : null}{r.workspace ? <span style={muted}> · {r.workspace}</span> : null}</td>
                  <td className="py-1 pr-3"><code className="text-xs">{r.key}</code></td>
                  <td className="py-1 pr-3 num text-xs whitespace-nowrap">{r.old_value ?? '—'} → {r.new_value ?? '—'}</td>
                  <td className="py-1 text-xs" style={muted}>{r.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScroll>
      )}
    </section>
  )
}
