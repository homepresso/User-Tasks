'use client'

/**
 * The Agent's build report (lib/assistants/tools/build-report.ts), as the
 * panel shows it: what was built (links), what needs attention (each issue
 * and its fix), the test runs, and the "Not live yet" checklist. The report
 * is computed by the server from the saved items — not the model's prose.
 */
import Link from 'next/link'
import { AlertTriangle, CheckCircle, Circle, ExternalLink, FlaskConical } from 'lucide-react'
import type { ChatItem } from '@/lib/assistants/history'

export function BuildReportCard({ item }: { item: Extract<ChatItem, { kind: 'build_report' }> }) {
  const r = item.report
  return (
    <div className="rounded-lg border border-border bg-panel text-xs" data-assistant-item="build_report">
      <p className="border-b border-border px-3 py-2 font-semibold">{item.title}</p>
      <section className="px-3 py-2" aria-label="What I built">
        <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-fg-muted">What I built</p>
        <ul className="space-y-0.5">
          {r.built.map((b, i) => (
            <li key={i} className="flex items-center gap-1.5">
              <CheckCircle className="size-3 shrink-0 text-success" aria-hidden="true" />
              <span className="text-fg-muted">{b.kind}</span>
              {b.href ? <Link href={b.href} className="inline-flex items-center gap-1 font-medium text-primary-text underline-offset-2 hover:underline">{b.name}<ExternalLink className="size-3" aria-hidden="true" /></Link> : <span className="font-medium">{b.name}</span>}
            </li>
          ))}
        </ul>
      </section>
      <section className="border-t border-border px-3 py-2" aria-label="What needs your attention" data-build-attention={r.attention.length}>
        <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-fg-muted">What needs your attention</p>
        {r.attention.length === 0 ? <p className="text-success">Nothing — every check passed.</p> : (
          <ul className="space-y-1">
            {r.attention.map((a, i) => (
              <li key={i} className="flex gap-1.5">
                <AlertTriangle className="mt-0.5 size-3 shrink-0 text-warning" aria-hidden="true" />
                <span><span className="font-medium">{a.item}:</span> {a.issue} <span className="text-fg-muted">— {a.fix}</span></span>
              </li>
            ))}
          </ul>
        )}
      </section>
      {r.tests.length > 0 && (
        <section className="border-t border-border px-3 py-2" aria-label="Tests">
          <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-fg-muted">Tests</p>
          <ul className="space-y-1">
            {r.tests.map((t, i) => (
              <li key={i} className="flex gap-1.5">
                <FlaskConical className={`mt-0.5 size-3 shrink-0 ${t.status === 'passed' ? 'text-success' : 'text-danger'}`} aria-hidden="true" />
                <span><span className="font-medium">{t.item}:</span> {t.summary}</span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="border-t border-border px-3 py-2" aria-label="Not live yet">
        <p className="mb-1 text-2xs font-medium uppercase tracking-wide text-fg-muted">Not live yet</p>
        {r.not_live.length === 0 ? <p className="text-success">Nothing left — it is ready to use.</p> : (
          <ul className="space-y-1">
            {r.not_live.map((n, i) => (
              <li key={i} className="flex gap-1.5">
                <Circle className="mt-0.5 size-3 shrink-0 text-fg-muted" aria-hidden="true" />
                <span><span className="font-medium">{n.item}:</span> {n.what} <span className="text-fg-muted">— {n.action}</span></span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
