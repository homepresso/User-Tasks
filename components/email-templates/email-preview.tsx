'use client'

/**
 * EmailPreview: THE way UserTasks shows an email (template editor, template
 * list, workflow Send Email / notification previews, app prompt previews).
 *
 *  - The HTML goes in an iframe with `sandbox=""` (no scripts, forms,
 *    popups, top navigation or same-origin access) through `srcdoc`, built by
 *    lib/email-editor/preview.ts buildPreviewDocument: sanitised, active
 *    content stripped, and a Content-Security-Policy with no scripts, frames
 *    or fetches; remote images follow the "Load remote images" toggle (the
 *    image policy: https / data only, or data only when blocked).
 *  - A header (inside the frame, like an inbox) with the subject, From, To
 *    and the preheader.
 *  - Toolbar: desktop / mobile width, light / dark (simulated client),
 *    zoom, header on / off, remote images, and an HTML / Plain text tab when
 *    the email has a text part (the text is shown as text, never as HTML).
 *  - Loading and error states (server-rendered previews).
 */

import { useMemo, useState, type ReactNode } from 'react'
import { AlertCircle, Code2, ImageOff, Image as ImageIcon, Mail, Monitor, Moon, Smartphone, Sun, Type, ZoomIn, ZoomOut } from 'lucide-react'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { IconButton } from '@/components/ui/icon-button'
import { Spinner } from '@/components/ui/spinner'
import { buildPreviewDocument } from '@/lib/email-editor/preview'
import { cn } from '@/lib/utils'

export type PreviewDevice = 'desktop' | 'mobile'
export type PreviewScheme = 'light' | 'dark'
export type PreviewPart = 'html' | 'text'

export interface EmailPreviewProps {
  /** Rendered HTML (variables already filled). */
  html: string
  subject: string
  preheader?: string
  /** Sender shown in the header (default "UserTasks"). */
  from?: string | null
  /** Recipients shown in the header (default "me"). */
  to?: string | null
  /** The plain-text part: adds an HTML / Plain text switch. */
  text?: string | null
  /** A server render is on its way (the last HTML, if any, stays dimmed). */
  loading?: boolean
  /** The preview could not be rendered: shown instead of the email. */
  error?: string | null
  /** Extra toolbar content (e.g. the sample data picker). */
  toolbarExtra?: ReactNode
  className?: string
  /** Start state (screenshots, tests). */
  initialDevice?: PreviewDevice
  initialScheme?: PreviewScheme
  initialPart?: PreviewPart
}

const ZOOMS = [50, 75, 90, 100, 125] as const

/** The iframe's srcdoc for these props (pure; exported for tests). */
export function emailPreviewDocument(p: Pick<EmailPreviewProps, 'html' | 'subject' | 'preheader' | 'from' | 'to'> & { dark?: boolean; remoteImages?: boolean; envelope?: boolean }): string {
  return buildPreviewDocument(p.html, {
    dark: !!p.dark,
    remoteImages: p.remoteImages !== false,
    envelope: p.envelope === false ? null : { subject: p.subject, preheader: p.preheader, ...(p.from ? { from: p.from } : {}), ...(p.to ? { to: p.to } : {}) },
  })
}

export function EmailPreview({ html, subject, preheader, from, to, text, loading = false, error = null, toolbarExtra, className, initialDevice = 'desktop', initialScheme = 'light', initialPart = 'html' }: EmailPreviewProps) {
  const [device, setDevice] = useState<PreviewDevice>(initialDevice)
  const [scheme, setScheme] = useState<PreviewScheme>(initialScheme)
  const [zoom, setZoom] = useState<number>(100)
  const [envelope, setEnvelope] = useState(true)
  const [remoteImages, setRemoteImages] = useState(true)
  const [part, setPart] = useState<PreviewPart>(initialPart)
  const hasText = typeof text === 'string' && text.trim() !== ''
  const showing: PreviewPart = hasText ? part : 'html'
  const doc = useMemo(
    () => emailPreviewDocument({ html, subject, preheader, from, to, dark: scheme === 'dark', remoteImages, envelope }),
    [html, scheme, remoteImages, envelope, subject, preheader, from, to],
  )
  const width = device === 'mobile' ? 375 : 720
  const scale = zoom / 100
  const zoomIndex = ZOOMS.indexOf(zoom as (typeof ZOOMS)[number])

  return (
    <div className={cn('flex min-h-0 flex-col', className)} data-email-preview="" aria-busy={loading || undefined}>
      <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle px-3 py-2">
        {hasText && (
          <SegmentedControl<PreviewPart>
            size="sm" aria-label="Email part" value={showing} onValueChange={setPart}
            options={[{ value: 'html', icon: <Code2 />, text: 'HTML' }, { value: 'text', icon: <Type />, text: 'Plain text' }]}
          />
        )}
        <SegmentedControl<PreviewDevice>
          size="sm" aria-label="Preview width" value={device} onValueChange={setDevice}
          options={[{ value: 'desktop', icon: <Monitor />, label: 'Desktop' }, { value: 'mobile', icon: <Smartphone />, label: 'Mobile' }]}
        />
        {showing === 'html' && <>
          <SegmentedControl<PreviewScheme>
            size="sm" aria-label="Email client colour scheme" value={scheme} onValueChange={setScheme}
            options={[{ value: 'light', icon: <Sun />, label: 'Light' }, { value: 'dark', icon: <Moon />, label: 'Dark mode (simulated)' }]}
          />
          <div className="flex items-center gap-0.5">
            <IconButton size="sm" label="Zoom out" icon={<ZoomOut />} disabled={zoomIndex <= 0} onClick={() => setZoom(ZOOMS[Math.max(0, zoomIndex - 1)])} />
            <span className="num w-10 text-center text-xs text-fg-muted" aria-live="polite">{zoom}%</span>
            <IconButton size="sm" label="Zoom in" icon={<ZoomIn />} disabled={zoomIndex >= ZOOMS.length - 1} onClick={() => setZoom(ZOOMS[Math.min(ZOOMS.length - 1, zoomIndex + 1)])} />
          </div>
          <IconButton size="sm" label={envelope ? 'Hide subject & preheader' : 'Show subject & preheader'} icon={<Mail />} aria-pressed={envelope} onClick={() => setEnvelope((v) => !v)} variant={envelope ? 'secondary' : 'ghost'} />
          <IconButton size="sm" label={remoteImages ? 'Block remote images' : 'Load remote images'} icon={remoteImages ? <ImageIcon /> : <ImageOff />} aria-pressed={remoteImages} onClick={() => setRemoteImages((v) => !v)} variant={remoteImages ? 'secondary' : 'ghost'} />
        </>}
        {loading && <Spinner size="sm" className="text-fg-muted" label="Rendering the preview" />}
        {toolbarExtra && <div className="ml-auto flex items-center gap-2">{toolbarExtra}</div>}
      </div>
      <div className={cn('relative min-h-0 flex-1 overflow-x-auto p-4', scheme === 'dark' && showing === 'html' ? 'bg-[#111]' : 'bg-muted')}>
        {error ? (
          <div className="mx-auto flex max-w-md items-start gap-2 rounded-lg border border-danger/40 bg-panel p-4 text-sm text-fg" role="alert" data-email-preview-error="">
            <AlertCircle size={16} className="mt-0.5 shrink-0 text-danger" />
            <div><p className="font-medium">The preview could not be shown</p><p className="mt-0.5 text-xs text-fg-muted">{error}</p></div>
          </div>
        ) : loading && !html ? (
          <div className="flex h-full min-h-[240px] items-center justify-center text-xs text-fg-muted" data-email-preview-loading=""><Spinner className="mr-2" /> Rendering the preview…</div>
        ) : showing === 'text' ? (
          <div className="mx-auto overflow-hidden rounded-lg bg-panel shadow-elev-1" style={{ maxWidth: width }} data-email-preview-text="">
            <div className="border-b border-border-subtle px-4 py-3">
              <p className="text-sm font-semibold text-fg">{subject || '(no subject)'}</p>
              <p className="mt-0.5 text-xs text-fg-muted">{from || 'UserTasks'} · to {to || 'me'}</p>
            </div>
            <pre className="whitespace-pre-wrap break-words p-4 font-mono text-xs text-fg">{text}</pre>
          </div>
        ) : (
          /* Scaled with a transform; the wrapper takes the scaled size so the page lays out around it. */
          <div className={cn('mx-auto h-full min-h-[480px] overflow-hidden rounded-lg shadow-elev-1', loading && 'opacity-60')} style={{ width: width * scale }}>
            <div style={{ width, height: `${100 / scale}%`, transform: `scale(${scale})`, transformOrigin: 'top left' }}>
              <iframe
                title="Email preview"
                sandbox=""
                referrerPolicy="no-referrer"
                srcDoc={doc}
                className="block h-full w-full border-0"
                style={{ backgroundColor: scheme === 'dark' ? '#1f1f1f' : '#ffffff' }}
                data-email-preview-frame=""
              />
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
