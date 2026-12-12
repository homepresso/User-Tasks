"use client"

import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { ChevronDown, Paperclip, SendHorizontal } from "lucide-react"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { RichTextField } from "@/components/forms/rich-text-field"
import { richTextPlainText } from "@/lib/forms/rich-text"
import { cn } from "@/lib/utils"
import { appIcon } from "./app-icon"

/**
 * A message composer (reusable; the conversation widget's reply box —
 * components/apps/widgets/conversation-reply-box.tsx): an auto-growing text
 * box or a rich text editor, a live counter near max_length, an attach
 * button that opens the files area (`files`), and Send — a split button
 * whose menu holds the other ways to send, or those drawn beside it.
 *
 * Keyboard: with sendOnEnter, Enter sends and Shift+Enter starts a new line
 * (never while an IME composes); Ctrl / ⌘+Enter always sends. While `busy`
 * everything is read-only and Send shows its spinner, so a reply can't go
 * twice. Sizes keep 16px text on phones (no zoom on focus) and touch-size
 * buttons; colours are theme tokens (light / dark).
 */

export interface ComposerValue { text: string; html: string }
export interface ComposerSend { key: number; label: string; icon?: string | null; disabled?: boolean }

/** What the box holds as a sendable value: its text (rich text: the editor's text). */
export function composerText(input: "text" | "rich_text", v: ComposerValue): string {
  return input === "rich_text" ? richTextPlainText(v.html) : v.text
}

/** The key decides: Enter sends with sendOnEnter (not Shift / Alt, not while composing); Ctrl / ⌘+Enter always. Pure; tested. */
export function sendsOnKey(e: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey"> & { isComposing?: boolean }, sendOnEnter: boolean): boolean {
  if (e.key !== "Enter" || e.isComposing) return false
  if (e.ctrlKey || e.metaKey) return true
  return sendOnEnter && !e.shiftKey && !e.altKey
}

export function MessageComposer({
  id, input = "text", toolbar = "basic", value, onChange, placeholder, maxLength, showCounter, sendOnEnter = true,
  sends, onSend, extraDisplay = "menu", busy = false, disabledReason, files, canSendEmpty = false, error, label = "Message",
}: {
  id: string
  input?: "text" | "rich_text"
  toolbar?: "basic" | "full"
  value: ComposerValue
  onChange: (v: ComposerValue) => void
  placeholder?: string | null
  maxLength?: number | null
  showCounter?: boolean
  sendOnEnter?: boolean
  /** The first is Send; the rest are the other ways to send (a split menu, or buttons). */
  sends: readonly ComposerSend[]
  onSend: (key: number) => void
  extraDisplay?: "menu" | "buttons"
  busy?: boolean
  /** Shown read-only with this reason (e.g. the ticket is closed). */
  disabledReason?: string | null
  /** The files area (opened by the attach button; open while it has files). */
  files?: { node: ReactNode; count: number } | null
  /** Send with no text (files only). */
  canSendEmpty?: boolean
  /** Why the last send failed (the draft is kept). */
  error?: string | null
  label?: string
}) {
  const box = useRef<HTMLTextAreaElement>(null)
  const [filesOpen, setFilesOpen] = useState(false)
  const text = composerText(input, value)
  const count = [...text].length
  const near = !!maxLength && count >= maxLength * 0.8
  const over = !!maxLength && count > maxLength
  const showCount = !!maxLength && (showCounter || near)
  const off = busy || !!disabledReason
  const empty = !text.trim() && !(canSendEmpty && (files?.count ?? 0) > 0)
  const blocked = off || empty || over

  // Auto-grow: the text box fits its text up to a third of the window, then scrolls.
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, Math.max(120, Math.round(window.innerHeight / 3)))}px`
  }, [value.text, input])

  const send = (key: number) => { if (!blocked) onSend(key) }
  const onKeyDown = (e: KeyboardEvent) => {
    if (!sendsOnKey({ key: e.key, shiftKey: e.shiftKey, altKey: e.altKey, ctrlKey: e.ctrlKey, metaKey: e.metaKey, isComposing: e.nativeEvent.isComposing }, sendOnEnter)) return
    e.preventDefault()
    send(sends[0]?.key ?? 0)
  }
  const [primary, ...extras] = sends
  const describedBy = [showCount ? `${id}-count` : null, disabledReason ? `${id}-reason` : null, error ? `${id}-error` : null].filter(Boolean).join(" ") || undefined
  const filesShown = !!files && (filesOpen || files.count > 0)

  return (
    <div className="space-y-1.5" data-message-composer aria-busy={busy || undefined}>
      {error && <p id={`${id}-error`} role="alert" className="rounded-md border border-danger bg-danger-wash px-2.5 py-1.5 text-xs text-danger" data-composer-error>{error}</p>}
      {filesShown && <div id={`${id}-files`} className="rounded-md border border-border-subtle bg-subtle/40 p-2" data-composer-files>{files!.node}</div>}
      <div className={cn("flex items-end gap-1.5 rounded-lg border border-border bg-panel p-1.5 focus-within:border-[var(--theme-primary)] focus-within:ring-1 focus-within:ring-[var(--theme-primary)]", off && "opacity-70")}
        onKeyDownCapture={input === "rich_text" ? (e) => { if ((e.target as HTMLElement).isContentEditable) onKeyDown(e) } : undefined}>
        {files && (
          <Button type="button" variant="ghost" size="icon" aria-label={filesShown ? "Hide attachments" : "Attach files"} aria-expanded={filesShown} aria-controls={`${id}-files`} disabled={off}
            onClick={() => setFilesOpen(!filesShown)} data-composer-attach>
            <Paperclip aria-hidden />{files.count > 0 && <span className="sr-only">{files.count} attached</span>}
          </Button>
        )}
        <div className="min-w-0 flex-1">
          {input === "rich_text" ? (
            <div className="max-h-[40vh] overflow-y-auto" data-composer-input="rich_text">
              <RichTextField id={id} value={value.html} placeholder={placeholder ?? undefined} disabled={off} config={{ max_length: maxLength ?? undefined, toolbar }}
                describedBy={describedBy} invalid={over} onChange={(html) => onChange({ text: richTextPlainText(html), html })} />
            </div>
          ) : (
            <textarea ref={box} id={id} rows={1} value={value.text} placeholder={placeholder ?? undefined} aria-label={label} readOnly={off} aria-disabled={off || undefined}
              aria-invalid={over || undefined} aria-describedby={describedBy} onKeyDown={onKeyDown} onChange={(e) => onChange({ text: e.target.value, html: "" })}
              className="block max-h-[40vh] min-h-9 w-full resize-none bg-transparent px-2 py-1.5 text-base leading-6 text-fg outline-none placeholder:text-fg-subtle sm:text-sm sm:leading-5" data-composer-input="text" />
          )}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {extraDisplay === "buttons" && extras.map((x) => (
            <Button key={x.key} type="button" variant="secondary" disabled={blocked || x.disabled} onClick={() => send(x.key)} data-composer-send={x.key}
              leadingIcon={x.icon ? (() => { const I = appIcon(x.icon); return <I aria-hidden /> })() : undefined}>{x.label}</Button>
          ))}
          <div className="inline-flex">
            <Button type="button" loading={busy} disabled={blocked || primary?.disabled} onClick={() => send(primary?.key ?? 0)} className={cn(extraDisplay === "menu" && extras.length > 0 && "rounded-r-none")}
              leadingIcon={<SendHorizontal aria-hidden />} data-composer-send={primary?.key ?? 0} aria-keyshortcuts={sendOnEnter ? "Enter" : "Control+Enter"}>
              {primary?.label ?? "Send"}
            </Button>
            {extraDisplay === "menu" && extras.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" size="icon" aria-label="More ways to send" disabled={blocked} className="rounded-l-none border-l border-l-[color-mix(in_srgb,var(--theme-on-primary)_30%,transparent)]" data-composer-more>
                    <ChevronDown aria-hidden />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" side="top">
                  {extras.map((x) => {
                    const I = x.icon ? appIcon(x.icon) : null
                    return <DropdownMenuItem key={x.key} disabled={x.disabled} icon={I ? <I /> : undefined} onSelect={() => send(x.key)} data-composer-send={x.key}>{x.label}</DropdownMenuItem>
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>
      </div>
      {(showCount || disabledReason) && (
        <div className="flex items-center gap-2 px-1 text-2xs">
          {disabledReason && <span id={`${id}-reason`} className="text-fg-muted" data-composer-reason>{disabledReason}</span>}
          {showCount && <span id={`${id}-count`} className={cn("num ml-auto", over ? "font-medium text-danger" : near ? "text-warning" : "text-fg-muted")} aria-live="polite" data-composer-counter>{count.toLocaleString("en-US")} / {maxLength!.toLocaleString("en-US")}</span>}
        </div>
      )}
    </div>
  )
}
