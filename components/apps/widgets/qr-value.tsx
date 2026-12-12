"use client"

import { useState } from "react"
import { useQuery } from "@tanstack/react-query"
import { Download, QrCode } from "lucide-react"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { serverQuery } from "@/lib/server-read"

/**
 * A value shown as a QR code (field format "qr"): a small code that opens
 * larger, with SVG and PNG downloads. The SVG is drawn on the server
 * ("apps.qr") — always dark on white, as scanners and printers need.
 */
export function QrValue({ text, label, size = 72 }: { text: string; label: string; size?: number }) {
  const [open, setOpen] = useState(false)
  const qr = useQuery({ queryKey: ["apps", "qr", text], queryFn: async () => (await serverQuery("apps.qr", { text: text.slice(0, 1000) })) as { svg: string | null; error?: string }, staleTime: Infinity })
  const svg = qr.data?.svg ?? null
  const src = svg ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` : null
  const file = label.replace(/[^\w .-]+/g, "").trim() || "qr-code"
  const download = (href: string, name: string) => { const a = document.createElement("a"); a.href = href; a.download = name; a.click() }
  const png = () => {
    if (!src) return
    const img = new Image()
    img.onload = () => {
      const canvas = document.createElement("canvas"); canvas.width = img.width * 2; canvas.height = img.height * 2
      const g = canvas.getContext("2d"); if (!g) return
      g.fillStyle = "#fff"; g.fillRect(0, 0, canvas.width, canvas.height); g.drawImage(img, 0, 0, canvas.width, canvas.height)
      download(canvas.toDataURL("image/png"), `${file}.png`)
    }
    img.src = src
  }
  if (qr.data && !svg) return <span className="text-2xs text-fg-muted" title={qr.data.error}>{text}</span>
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="inline-flex rounded border border-border p-0.5 hover:ring-2 hover:ring-[var(--theme-primary)]" style={{ backgroundColor: "#fff" }} aria-label={`Show the QR code for ${label}`} data-qr-value>
        {/* eslint-disable-next-line @next/next/no-img-element -- an SVG drawn on our server */}
        {src ? <img src={src} alt="" width={size} height={size} /> : <QrCode className="text-fg-muted" style={{ width: size, height: size }} aria-hidden />}
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="sm" title={label} description={text.length > 80 ? `${text.slice(0, 80)}…` : text}>
          <DialogBody className="flex justify-center">
            {/* eslint-disable-next-line @next/next/no-img-element -- an SVG drawn on our server */}
            {src && <img src={src} alt={`QR code: ${text}`} className="w-64 max-w-full" />}
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" leadingIcon={<Download />} disabled={!src} onClick={() => src && download(src, `${file}.svg`)}>SVG</Button>
            <Button leadingIcon={<Download />} disabled={!src} onClick={png}>PNG</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
