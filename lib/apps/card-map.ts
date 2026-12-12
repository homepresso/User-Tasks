import type { CardTemplate, WidgetConfig } from './schema'
import { displayText, formatCardField, type CardColumn } from './field-format'
import type { Card } from '@/lib/services/app-card-sources'

/* eslint-disable @typescript-eslint/no-explicit-any -- records of any shape */

/**
 * A record → a card view's card through its template (pure, client-safe):
 * the server maps every card with it (lib/services/app-card-sources.ts), and
 * the page maps an optimistic change of a card with the same template
 * (lib/apps/optimistic.ts) so a pending card looks like the confirmed one.
 */
/** A value at a key or dotted path of a record. */
export function pick(record: Record<string, unknown>, key: string | null | undefined): unknown {
  if (!key) return undefined
  if (Object.prototype.hasOwnProperty.call(record, key)) return record[key]
  let cursor: any = record
  for (const part of key.split('.')) {
    if (cursor === null || cursor === undefined || typeof cursor !== 'object') return undefined
    if (part === '__proto__' || part === 'constructor' || part === 'prototype') return undefined
    cursor = cursor[part]
  }
  return cursor
}

const safeImage = (v: string | null) => (v && /^(https:\/\/|\/(?!\/))/i.test(v) ? v.slice(0, 2000) : null)

/** Keys a card's template and actions read (only these values are sent to the browser). */
export function templateKeys(t: CardTemplate, actions: WidgetConfig<'card_view'>['actions'], extra: Array<string | null | undefined> = []): string[] {
  const keys = [t.title, t.subtitle, t.description, t.image, t.badge, t.footer, ...t.fields.map((f) => f.key), t.images, t.accent_key, ...(t.badges ?? []).map((b) => b.key), ...extra]
  for (const a of actions) {
    if (a.kind === 'open_page') keys.push(a.value_key)
    if (a.kind === 'open_form') keys.push(...a.prefill.map((p) => p.key))
    if (a.kind === 'open_url') for (const m of a.url.matchAll(/\{\{\s*([\w.-]+)\s*\}\}/g)) keys.push(m[1])
  }
  return [...new Set(keys.filter((k): k is string => !!k))]
}

/** Most record columns a card carries for rules, and the longest value (characters). */
export const CARD_ROW_KEYS = 80
export const CARD_ROW_VALUE_MAX = 500

/** The record's columns a card carries for rules (`keys`: 'all', or only these), leaving out the template's own values. */
export function cardRow(record: Record<string, unknown>, keys: 'all' | readonly string[], values: Record<string, string>): Record<string, string> | undefined {
  const out: Record<string, string> = {}
  const list = keys === 'all' ? Object.keys(record) : keys
  let n = 0
  for (const k of list) {
    if (n >= CARD_ROW_KEYS) break
    if (!k || k in values || k === '__proto__' || k === 'constructor' || k === 'prototype') continue
    const v = displayText(keys === 'all' ? record[k] : pick(record, k))
    if (v === null) continue
    out[k] = v.slice(0, CARD_ROW_VALUE_MAX)
    n++
  }
  return n ? out : undefined
}

/** One record → a card through the template (`columns`: the data table's, for column currencies; `currency`: a fallback such as a board's). */
export function toCard(record: Record<string, unknown>, id: string, c: Pick<WidgetConfig<'card_view'>, 'template' | 'actions' | 'click_key'> & { group_by?: string | null }, columns: readonly CardColumn[] = [], o: { currency?: string | null; rowKeys?: 'all' | readonly string[] } = {}): Card {
  const t = c.template
  const badge = displayText(pick(record, t.badge))
  const tone = badge ? (t.badge_colors.find((b) => b.value.toLowerCase() === badge.toLowerCase())?.tone ?? 'neutral') : 'neutral'
  const values: Record<string, string> = {}
  for (const k of templateKeys(t, c.actions, [c.click_key, c.group_by])) {
    const v = displayText(pick(record, k))
    if (v !== null) values[k] = v
  }
  return {
    id,
    title: displayText(pick(record, t.title)) ?? (t.title ? '—' : 'Untitled'),
    subtitle: displayText(pick(record, t.subtitle)),
    description: displayText(pick(record, t.description)),
    image: t.image_style === 'none' ? null : safeImage(displayText(pick(record, t.image))),
    badge, badge_tone: tone,
    fields: t.fields.map((f) => {
      const { value, progress, secondary, empty, tone_text, tone } = formatCardField(f, pick(record, f.key), { row: record as Record<string, unknown>, column: columns.find((col) => col?.key === f.key), currency: o.currency })
      const shownTone = tone_text ?? (f.tone_rules?.length ? tone : undefined)
      if (f.format === 'icon' || f.format === 'color') { const raw = displayText(pick(record, f.key)) ?? ''; return { label: f.label ?? f.key, icon: f.icon ?? null, value: raw.slice(0, 80), kind: f.format, ...(f.format === 'icon' && f.icon_set ? { set: f.icon_set } : {}) } }
      return { label: f.label ?? f.key, icon: f.icon ?? null, value, ...(progress !== undefined ? { progress } : {}), ...(secondary ? { secondary } : {}), ...(empty ? { empty } : {}), ...(shownTone ? { tone: shownTone } : {}) }
    }),
    footer: t.footer && t.footer_format && t.footer_format !== 'text' ? (displayText(pick(record, t.footer)) === null ? null : formatCardField({ key: t.footer, format: t.footer_format }, pick(record, t.footer), { column: columns.find((col) => col?.key === t.footer), currency: o.currency }).value) : displayText(pick(record, t.footer)),
    values,
    ...cardExtras(record, t, c.group_by),
    ...(o.rowKeys ? (() => { const row = cardRow(record, o.rowKeys, values); return row ? { row } : {} })() : {}),
  }
}

const toneFor = (colors: ReadonlyArray<{ value: string; tone: Card['badge_tone'] }> | undefined, v: string | null): Card['badge_tone'] | undefined =>
  v ? colors?.find((b) => b.value.toLowerCase() === v.toLowerCase())?.tone : undefined

/** The template's optional parts (images, more badges, accent, group) — nothing when the template doesn't use them. */
export function cardExtras(record: Record<string, unknown>, t: CardTemplate, groupBy?: string | null): Pick<Card, 'images' | 'badges' | 'accent' | 'group'> {
  const out: Pick<Card, 'images' | 'badges' | 'accent' | 'group'> = {}
  if (t.images) {
    const raw = pick(record, t.images)
    const list = (Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : [])
      .map((v) => (typeof v === 'string' ? v : v && typeof v === 'object' ? String((v as any).url ?? (v as any).src ?? '') : '')).map((v) => safeImage(v.trim() || null)).filter((v): v is string => !!v)
    if (list.length) out.images = { urls: list.slice(0, 4), count: list.length }
  }
  const badges = (t.badges ?? []).map((b) => { const text = displayText(pick(record, b.key)); return text ? { text: text.slice(0, 80), tone: toneFor(b.colors, text) ?? 'neutral' } : null }).filter((b): b is NonNullable<typeof b> => !!b)
  if (badges.length) out.badges = badges
  if (t.accent_key) { const tone = toneFor(t.accent_colors, displayText(pick(record, t.accent_key))); if (tone) out.accent = tone }
  if (groupBy) out.group = displayText(pick(record, groupBy)) ?? ''
  return out
}
