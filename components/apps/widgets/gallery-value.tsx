"use client"

import { useState } from "react"
import { ChevronLeft, ChevronRight, Download, ExternalLink, FileText } from "lucide-react"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { linkItems } from "@/lib/apps/link-items"

/**
 * A list of images / files from a record field: "gallery" — thumbnails that
 * open in a lightbox (previous / next, open, download all); "links" — each
 * item as a link chip. Items are URLs or { url | downloadUrl | href, name };
 * only https and same-site links are shown (lib/apps/link-items.ts).
 */
export function GalleryValue({ value, label }: { value: unknown; label: string }) {
  const items = linkItems(value)
  const [at, setAt] = useState<number | null>(null)
  if (!items.length) return <span className="text-fg-subtle">—</span>
  const images = items.filter((i) => i.image)
  const files = items.filter((i) => !i.image)
  const shown = at !== null ? images[at] : null
  const downloadAll = () => { for (const i of items) window.open(i.url, "_blank", "noopener,noreferrer") }
  return (
    <div className="space-y-1.5" data-gallery>
      {images.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {images.map((img, i) => (
            <button key={img.url} type="button" onClick={() => setAt(i)} className="overflow-hidden rounded-md border border-border hover:ring-2 hover:ring-[var(--theme-primary)]" aria-label={`Open ${img.name} (${i + 1} of ${images.length})`}>
              {/* eslint-disable-next-line @next/next/no-img-element -- an external https image from the API */}
              <img src={img.url} alt="" className="size-20 object-cover" loading="lazy" referrerPolicy="no-referrer" />
            </button>
          ))}
        </div>
      )}
      {files.length > 0 && <LinkChips items={files} />}
      {items.length > 1 && <button type="button" onClick={downloadAll} className="inline-flex items-center gap-1 text-2xs text-primary-text hover:underline"><Download className="size-3" aria-hidden />Open all ({items.length})</button>}
      <Dialog open={!!shown} onOpenChange={(o) => { if (!o) setAt(null) }}>
        {shown && at !== null && (
          <DialogContent size="lg" title={label} description={`${at + 1} of ${images.length} · ${shown.name}`}>
            <DialogBody className="flex items-center justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element -- an external https image from the API */}
              <img src={shown.url} alt={shown.name} className="max-h-[70vh] max-w-full rounded-md object-contain" referrerPolicy="no-referrer" />
            </DialogBody>
            <DialogFooter>
              <Button variant="ghost" leadingIcon={<ChevronLeft />} disabled={images.length < 2} onClick={() => setAt((at - 1 + images.length) % images.length)}>Previous</Button>
              <Button variant="ghost" leadingIcon={<ChevronRight />} disabled={images.length < 2} onClick={() => setAt((at + 1) % images.length)}>Next</Button>
              <a href={shown.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-sm text-primary-text hover:underline"><ExternalLink className="size-4" aria-hidden />Open</a>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}

export function LinkChips({ items }: { items: ReturnType<typeof linkItems> }) {
  if (!items.length) return <span className="text-fg-subtle">—</span>
  return (
    <ul className="flex flex-wrap gap-1" data-links>
      {items.map((i) => (
        <li key={i.url}><a href={i.url} target="_blank" rel="noopener noreferrer" className="inline-flex max-w-56 items-center gap-1 rounded-full border border-border px-2 py-0.5 text-xs text-primary-text hover:bg-subtle"><FileText className="size-3 shrink-0" aria-hidden /><span className="truncate">{i.name}</span></a></li>
      ))}
    </ul>
  )
}
