/**
 * Timeline (conversation widget, mode "timeline", and the merged timeline
 * over several sources): how an event's raw value becomes what people read
 * — its title (title_labels / labels, else snake_case humanised), its icon
 * (icons) and its dot colour (tones) — and the Today / Yesterday / date
 * headings of group_by_date. Pure and client-safe: the server maps items
 * with it (lib/services/app-reference-widgets.ts), the widget groups them
 * (components/apps/widgets/timeline-view.tsx); __tests__/apps-timeline.test.ts.
 */

import { toDate, formatDay } from '@/lib/format/date'

export const TIMELINE_TONES = ['neutral', 'info', 'success', 'warning', 'danger', 'accent'] as const
export type TimelineTone = (typeof TIMELINE_TONES)[number]

/** A value's entry in a value → x map, matched case-insensitively (and ignoring surrounding spaces). */
export function lookupValue<T>(map: Readonly<Record<string, T>> | null | undefined, key: string | null | undefined): T | undefined {
  if (!map || key === null || key === undefined) return undefined
  const k = String(key).trim()
  if (!k) return undefined
  if (Object.prototype.hasOwnProperty.call(map, k)) return map[k]
  const lower = k.toLowerCase()
  for (const [name, value] of Object.entries(map)) if (name.trim().toLowerCase() === lower) return value
  return undefined
}

/** One identifier-like token: snake_case, kebab-case, SCREAMING_SNAKE or a plain lowercase word. */
const KEY_RE = /^[A-Za-z0-9]+(?:[_-]+[A-Za-z0-9]+)*$/

/**
 * A machine key in words: class_deactivated → "Class deactivated",
 * HOST_PAYMENT_RECORDED → "Host payment recorded", created → "Created".
 * Text that is already words (spaces), or a single mixed-case token
 * (iPhone, OAuth), is kept as it is.
 */
export function humaniseKey(value: string): string {
  const v = value.trim()
  if (!v || !KEY_RE.test(v)) return value
  const separated = /[_-]/.test(v)
  if (!separated && v !== v.toLowerCase()) return value
  const words = v.split(/[_-]+/).filter(Boolean)
  const text = words.map((w) => (w === w.toUpperCase() && separated ? w.toLowerCase() : w)).join(' ')
  return text.charAt(0).toUpperCase() + text.slice(1)
}

export interface TitleOptions {
  /** value → label (title_labels; the cards' `labels` format is accepted too). */
  labels?: Readonly<Record<string, string>> | null
  /** Humanise a key without a label (default true). */
  humanise?: boolean | null
}

/** What a timeline item's title reads: its label, else the humanised key, else the value as it is. */
export function timelineTitle(raw: string | null | undefined, opts: TitleOptions = {}): string | null {
  if (raw === null || raw === undefined) return null
  const text = String(raw)
  if (!text.trim()) return null
  const label = lookupValue(opts.labels ?? undefined, text)
  if (label) return label
  return opts.humanise === false ? text : humaniseKey(text)
}

/** The labels of a timeline config: title_labels, then `labels` (the card format's name) for values title_labels doesn't name. */
export function titleLabelsOf(c: { title_labels?: Record<string, string> | null; labels?: Record<string, string> | null }): Record<string, string> | undefined {
  if (!c.title_labels && !c.labels) return undefined
  return { ...(c.labels ?? {}), ...(c.title_labels ?? {}) }
}

/** A tone for a value (tones map), else the fallback; only known tones. */
export function timelineTone(map: Readonly<Record<string, string>> | null | undefined, key: string | null | undefined, fallback?: string | null): TimelineTone | null {
  const t = lookupValue(map ?? undefined, key) ?? fallback ?? null
  return t && (TIMELINE_TONES as readonly string[]).includes(t) ? (t as TimelineTone) : null
}

/* ── Date headings ───────────────────────────────────────────────────── */

export interface DayOptions { timeZone?: string; now?: Date | number; locale?: string }

/** The calendar day of a time in the zone, as YYYY-MM-DD (null for no / a bad time). */
export function dayKey(at: unknown, opts: DayOptions = {}): string | null {
  const d = toDate(at as string | number | Date | null | undefined)
  if (!d) return null
  try {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', ...(opts.timeZone ? { timeZone: opts.timeZone } : {}) }).format(d)
  } catch {
    return new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
  }
}

/** A day's heading: "Today", "Yesterday", "Tomorrow", else "Mon 1 Dec" ("Mon 1 Dec 2025" in another year). */
export function dayHeading(key: string, opts: DayOptions = {}): string {
  const now = opts.now === undefined ? new Date() : new Date(opts.now)
  const today = dayKey(now, opts)
  if (key === today) return 'Today'
  const [y, m, d] = key.split('-').map(Number)
  const [ty, tm, td] = (today ?? key).split('-').map(Number)
  const diff = Math.round((Date.UTC(y, m - 1, d) - Date.UTC(ty, tm - 1, td)) / 86_400_000)
  if (diff === -1) return 'Yesterday'
  if (diff === 1) return 'Tomorrow'
  // Noon UTC of that calendar day, formatted in UTC: the same calendar day whatever the zone.
  const noon = new Date(Date.UTC(y, m - 1, d, 12))
  const weekday = new Intl.DateTimeFormat(opts.locale ?? 'en-GB', { weekday: 'short', timeZone: 'UTC' }).format(noon)
  return `${weekday} ${formatDay(noon, { timeZone: 'UTC', locale: opts.locale, now: new Date(Date.UTC(ty, tm - 1, td, 12)) })}`
}

export type TimelineRow<T> = { kind: 'heading'; key: string; label: string } | { kind: 'item'; item: T }

/**
 * Items with a heading before each new day (group_by_date), in the order
 * given; items without a time go under an "Undated" heading.
 */
export function groupTimelineByDay<T extends { at?: unknown }>(items: readonly T[], opts: DayOptions = {}): Array<TimelineRow<T>> {
  const out: Array<TimelineRow<T>> = []
  let current: string | undefined
  for (const item of items) {
    const key = dayKey(item.at, opts) ?? 'undated'
    if (key !== current) {
      current = key
      out.push({ kind: 'heading', key, label: key === 'undated' ? 'Undated' : dayHeading(key, opts) })
    }
    out.push({ kind: 'item', item })
  }
  return out
}

/* ── Icons ───────────────────────────────────────────────────────────── */

/**
 * An icon for an event key without one in `icons`, by the words in it
 * (class_deactivated → PowerOff, host_payment_recorded → Banknote,
 * user_deleted → Trash2), first match wins; null when nothing fits (the
 * widget then draws a plain dot). Every name is a lucide icon
 * (__tests__/apps-timeline.test.ts checks them).
 */
const ICON_WORDS: ReadonlyArray<[RegExp, string]> = [
  [/\b(delet|remov|purg|destroy)/, 'Trash2'],
  [/\b(ban|bans|banned|unban|unbanned)\b|\b(block|suspend)/, 'Ban'],
  [/\b(deactivat|disabl|withdr|unpublish)/, 'PowerOff'],
  [/\b(activat|enabl|publish)/, 'Power'],
  [/\b(cancel|reject|declin|fail)/, 'CircleX'],
  [/\b(approv|complet|verif|resolv|accept|done|success)/, 'CircleCheck'],
  [/\b(refund|revers|undo|restor)/, 'Undo2'],
  [/\b(pay|paid|payout|charge|invoice|earning|balance|credit|debit)/, 'Banknote'],
  [/\b(email|mail|template)/, 'Mail'],
  [/\b(ticket|support)/, 'LifeBuoy'],
  [/\b(comment|message|note|repl)/, 'MessageSquare'],
  [/\b(login|signin|sign in|log in|logged in)/, 'LogIn'],
  [/\b(logout|signout|sign out|log out|logged out)/, 'LogOut'],
  [/\b(password|key|token|secret|mfa|2fa)/, 'KeyRound'],
  [/\b(role|permission|access|admin)/, 'ShieldCheck'],
  [/\b(invit|signup|sign up|register|join)/, 'UserPlus'],
  [/\b(book|class|session|schedul|event|reserv)/, 'CalendarDays'],
  [/\b(review|rating|rate)/, 'Star'],
  [/\b(upload|import)/, 'Upload'],
  [/\b(download|export)/, 'Download'],
  [/\b(send|sent|notif)/, 'Send'],
  [/\bcreat|\b(add|added|adds|new)\b/, 'Plus'],
  [/\b(updat|edit|chang|sav|renam|modif)/, 'Pencil'],
]

/** A machine key (class_deactivated, user-deleted, created), not words or a name. */
export function isKeyLike(value: string | null | undefined): boolean {
  const v = (value ?? '').trim()
  return !!v && KEY_RE.test(v) && (/[_-]/.test(v) || v === v.toLowerCase())
}

export function guessTimelineIcon(key: string | null | undefined): string | null {
  if (!key || !isKeyLike(key)) return null
  // Words: snake / kebab / camel case and spaces all split to "word word".
  const words = ` ${String(key).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `
  for (const [re, icon] of ICON_WORDS) if (re.test(words)) return icon
  return null
}

/** Every icon guessTimelineIcon can answer (tests check each is a known icon). */
export const GUESSED_TIMELINE_ICONS: readonly string[] = [...new Set(ICON_WORDS.map(([, icon]) => icon))]
