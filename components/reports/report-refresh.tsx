'use client'

import { useEffect, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { formatAbsolute, formatRelative } from '@/lib/format/date'
import { cn } from '@/lib/utils'

/** "Updated just now" / "Updated 5 min ago", kept current while shown. */
export function useUpdatedLabel(at: Date | null): string | null {
  const [, tick] = useState(0)
  useEffect(() => {
    if (!at) return
    const id = window.setInterval(() => tick((n) => n + 1), 30_000)
    return () => window.clearInterval(id)
  }, [at])
  if (!at) return null
  const rel = formatRelative(at)
  return rel === 'Just now' ? 'Updated just now' : `Updated ${rel}`
}

/**
 * Refresh for a report (viewer header) or a report widget: runs everything
 * again on the server with the viewer's own access, never from a cache, and
 * shows a spinner while it runs and the last refresh time after.
 */
export function ReportRefreshButton({ onRefresh, refreshing, updatedAt, label = 'Refresh', className }: {
  onRefresh: () => void
  refreshing: boolean
  updatedAt: Date | null
  label?: string
  className?: string
}) {
  const updated = useUpdatedLabel(updatedAt)
  return (
    <div className={cn('flex items-center gap-2', className)}>
      {updated && (
        <span className="hidden text-xs text-fg-muted sm:inline" title={updatedAt ? formatAbsolute(updatedAt) : undefined} aria-live="polite" data-report-updated>
          {refreshing ? 'Refreshing…' : updated}
        </span>
      )}
      <Button variant="secondary" onClick={onRefresh} disabled={refreshing} aria-busy={refreshing || undefined}
        leadingIcon={<RefreshCw className={cn(refreshing && 'animate-spin')} />} data-report-refresh>
        {label}
      </Button>
    </div>
  )
}

/** The preview URL for a run: ?timezone (chart buckets) and ?fresh=1 for an explicit refresh. */
export function reportPreviewUrl(opts: { fresh?: boolean } = {}): string {
  const params = new URLSearchParams()
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (timezone) params.set('timezone', timezone)
  if (opts.fresh) params.set('fresh', '1')
  const qs = params.toString()
  return `/api/v1/reports/preview${qs ? `?${qs}` : ''}`
}
