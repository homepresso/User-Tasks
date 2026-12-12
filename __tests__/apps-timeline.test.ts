import { describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const reads = vi.hoisted(() => ({ byRef: {} as Record<string, unknown> }))
vi.mock('@/lib/services/app-reference-source', async (orig) => ({ ...(await orig<object>()), readReferenceSource: vi.fn(async (_ctx: unknown, c: { reference_id: string }) => reads.byRef[c.reference_id]) }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/apps/x', useSearchParams: () => new URLSearchParams() }))

import { WIDGET_CONFIG_SCHEMAS } from '@/lib/apps/schema'
import { isKnownIcon } from '@/lib/apps/icon-names'
import {
  GUESSED_TIMELINE_ICONS, dayHeading, dayKey, groupTimelineByDay, guessTimelineIcon, humaniseKey, isKeyLike, lookupValue, timelineTitle, timelineTone, titleLabelsOf,
} from '@/lib/apps/timeline'
import { referenceConversation } from '@/lib/services/app-reference-widgets'
import { TimelineView } from '@/components/apps/widgets/timeline-view'

const AUDIT = '0f000000-0000-4000-8000-0000000000c1'
const extra = { params: {}, filters: {}, widgetKey: 'w', preview: false } as never
const rows = (records: Array<Record<string, unknown>>) => ({ records, single: null, truncated: false, name: 'Audit', cached: false, next_cursor: null })
const auditRows = [
  { id: 'a1', action: 'class_deactivated', timestamp: '2026-12-01T10:00:00Z', reason: 'Host asked' },
  { id: 'a2', action: 'host_payment_recorded', timestamp: '2026-12-02T10:00:00Z', reason: 'Payout $120.00' },
  { id: 'a3', action: 'user_deleted', timestamp: '2026-12-03T09:00:00Z' },
  { id: 'a4', action: 'support_ticket_created_for_user', timestamp: '2026-12-03T10:00:00Z' },
  { id: 'a5', action: 'email_template_saved', timestamp: '2026-12-03T11:00:00Z' },
]

describe('timeline titles', () => {
  it('humanises snake_case / kebab / SCREAMING keys, keeps words and mixed-case tokens', () => {
    expect(humaniseKey('class_deactivated')).toBe('Class deactivated')
    expect(humaniseKey('HOST_PAYMENT_RECORDED')).toBe('Host payment recorded')
    expect(humaniseKey('user-deleted')).toBe('User deleted')
    expect(humaniseKey('created')).toBe('Created')
    expect(humaniseKey('Booked Pottery')).toBe('Booked Pottery')
    expect(humaniseKey('iPhone')).toBe('iPhone')
    expect(isKeyLike('class_deactivated')).toBe(true)
    expect(isKeyLike('Jane Doe')).toBe(false)
  })
  it('labels first (case-insensitive), then humanise (default on), raw when humanise is false', () => {
    const labels = { class_deactivated: 'Class withdrawn' }
    expect(timelineTitle('class_deactivated', { labels })).toBe('Class withdrawn')
    expect(timelineTitle('CLASS_DEACTIVATED', { labels })).toBe('Class withdrawn')
    expect(timelineTitle('user_deleted', { labels })).toBe('User deleted')
    expect(timelineTitle('user_deleted', { labels, humanise: false })).toBe('user_deleted')
    expect(timelineTitle('', {})).toBeNull()
    expect(timelineTitle(null, {})).toBeNull()
  })
  it('title_labels win over the card-format `labels` spelling', () => {
    expect(titleLabelsOf({ labels: { a: 'From labels', b: 'B' }, title_labels: { a: 'From title_labels' } })).toEqual({ a: 'From title_labels', b: 'B' })
    expect(titleLabelsOf({})).toBeUndefined()
    expect(lookupValue({ Paid: 1 }, ' paid ')).toBe(1)
  })
  it('tones: known tones only, with a fallback', () => {
    expect(timelineTone({ user_deleted: 'danger' }, 'USER_DELETED')).toBe('danger')
    expect(timelineTone({ x: 'purple' }, 'x')).toBeNull()
    expect(timelineTone({}, 'x', 'info')).toBe('info')
    expect(timelineTone(undefined, 'x')).toBeNull()
  })
})

describe('timeline icons', () => {
  it('guesses an icon from the words of a key; names and words get none', () => {
    expect(guessTimelineIcon('class_deactivated')).toBe('PowerOff')
    expect(guessTimelineIcon('host_payment_recorded')).toBe('Banknote')
    expect(guessTimelineIcon('user_deleted')).toBe('Trash2')
    expect(guessTimelineIcon('support_ticket_created_for_user')).toBe('LifeBuoy')
    expect(guessTimelineIcon('email_template_saved')).toBe('Mail')
    expect(guessTimelineIcon('bank_verified')).toBe('CircleCheck')
    expect(guessTimelineIcon('host_banned')).toBe('Ban')
    expect(guessTimelineIcon('Jane Doe')).toBeNull()
    expect(guessTimelineIcon('zzz_qqq')).toBeNull()
  })
  it('every guessed icon is a real lucide icon', () => {
    for (const name of GUESSED_TIMELINE_ICONS) expect(isKnownIcon(name), name).toBe(true)
  })
})

describe('date headings', () => {
  const now = new Date('2026-12-03T12:00:00Z')
  it('Today / Yesterday / weekday + date, in the time zone', () => {
    expect(dayKey('2026-12-03T10:00:00Z', { timeZone: 'UTC' })).toBe('2026-12-03')
    // 23:30 UTC on the 2nd is the 3rd in Auckland.
    expect(dayKey('2026-12-02T23:30:00Z', { timeZone: 'Pacific/Auckland' })).toBe('2026-12-03')
    expect(dayHeading('2026-12-03', { timeZone: 'UTC', now })).toBe('Today')
    expect(dayHeading('2026-12-02', { timeZone: 'UTC', now })).toBe('Yesterday')
    expect(dayHeading('2026-12-01', { timeZone: 'UTC', now })).toBe('Tue 1 Dec')
    expect(dayHeading('2025-12-01', { timeZone: 'UTC', now })).toBe('Mon 1 Dec 2025')
  })
  it('a heading before each new day, in the order given; undated items get their own', () => {
    const out = groupTimelineByDay([{ at: '2026-12-03T11:00:00Z' }, { at: '2026-12-03T09:00:00Z' }, { at: '2026-12-01T10:00:00Z' }, { at: null }], { timeZone: 'UTC', now })
    expect(out.map((r) => (r.kind === 'heading' ? `# ${r.label}` : 'item'))).toEqual(['# Today', 'item', 'item', '# Tue 1 Dec', 'item', '# Undated', 'item'])
  })
})

describe('timeline spec options', () => {
  it('schema: title_labels / labels / humanise / tones / tone_field / tone / group_by_date, also per source', () => {
    const c = WIDGET_CONFIG_SCHEMAS.conversation.parse({
      mode: 'timeline', title_field: 'action', icon_field: 'action', icons: { user_deleted: 'Trash2' }, title_labels: { class_deactivated: 'Class withdrawn' }, labels: { a: 'A' },
      humanise: false, tones: { user_deleted: 'danger' }, tone_field: 'action', tone: 'info', group_by_date: true,
      sources: [{ reference_id: AUDIT, time_field: 't', title: '{{action}}', title_labels: { x: 'X' }, tones: { x: 'success' }, tone: 'neutral', humanise: true }],
    })
    expect(c).toMatchObject({ humanise: false, group_by_date: true, tones: { user_deleted: 'danger' }, tone: 'info' })
    expect(c.sources?.[0]).toMatchObject({ title_labels: { x: 'X' }, tones: { x: 'success' } })
    expect(WIDGET_CONFIG_SCHEMAS.conversation.safeParse({ mode: 'timeline', tones: { x: 'purple' } }).success).toBe(false)
    expect(WIDGET_CONFIG_SCHEMAS.conversation.safeParse({ mode: 'timeline', group_by_date: 'yes' }).success).toBe(false)
  })
  it('one reference: labels, humanised keys, icons (mapped, else guessed), tones and the grouping flag', async () => {
    reads.byRef = { [AUDIT]: rows(auditRows) }
    const out = await referenceConversation({} as never, {
      reference_id: AUDIT, results_path: 'rows', mode: 'timeline', time_field: 'timestamp', title_field: 'action', icon_field: 'action', details_field: 'reason',
      title_labels: { class_deactivated: 'Class withdrawn' }, icons: { email_template_saved: 'FileText' }, tones: { user_deleted: 'danger', host_payment_recorded: 'success' }, group_by_date: true,
    } as never, extra) as { group_by_date: boolean; items: Array<{ title: string; icon: string | null; tone: string | null; details: string | null }> }
    expect(out.group_by_date).toBe(true)
    expect(out.items.map((i) => i.title)).toEqual(['Class withdrawn', 'Host payment recorded', 'User deleted', 'Support ticket created for user', 'Email template saved'])
    expect(out.items.map((i) => i.icon)).toEqual(['PowerOff', 'Banknote', 'Trash2', 'LifeBuoy', 'FileText'])
    expect(out.items.map((i) => i.tone)).toEqual([null, 'success', 'danger', null, null])
    expect(out.items[1].details).toBe('Payout $120.00')
  })
  it('humanise: false keeps raw titles; a chat keeps its titles as they are', async () => {
    reads.byRef = { [AUDIT]: rows(auditRows.slice(0, 1)) }
    const raw = await referenceConversation({} as never, { reference_id: AUDIT, mode: 'timeline', title_field: 'action', humanise: false } as never, extra) as { items: Array<{ title: string }> }
    expect(raw.items[0].title).toBe('class_deactivated')
    const chat = await referenceConversation({} as never, { reference_id: AUDIT, mode: 'chat', title_field: 'action' } as never, extra) as { items: Array<{ title: string; icon: string | null; tone: string | null }> }
    expect(chat.items[0]).toMatchObject({ title: 'class_deactivated', icon: null, tone: null })
  })
  it('merged sources: per-source title_labels, tones (by icon_field) and a fixed tone', async () => {
    const T = '0f000000-0000-4000-8000-0000000000c2'
    reads.byRef = { [AUDIT]: rows(auditRows.slice(0, 2)), [T]: rows([{ id: 't1', status: 'open', createdAt: '2026-11-30T10:00:00Z' }]) }
    const out = await referenceConversation({} as never, { mode: 'timeline', group_by_date: true, sources: [
      { reference_id: AUDIT, time_field: 'timestamp', title: '{{action}}', icon_field: 'action', title_labels: { class_deactivated: 'Class withdrawn' }, tones: { host_payment_recorded: 'success' } },
      { reference_id: T, label: 'Tickets', time_field: 'createdAt', title: 'Opened a ticket', icon: 'LifeBuoy', tone: 'warning' },
    ] } as never, extra) as { group_by_date: boolean; items: Array<{ title: string; icon: string | null; tone: string | null }> }
    expect(out.group_by_date).toBe(true)
    expect(out.items.map((i) => [i.title, i.icon, i.tone])).toEqual([
      ['Host payment recorded', 'Banknote', 'success'],
      ['Class withdrawn', 'PowerOff', null],
      ['Opened a ticket', 'LifeBuoy', 'warning'],
    ])
  })
})

describe('timeline rendering', () => {
  const widget = { id: 'tl', type: 'conversation', w: 6, h: 8, title: 'Timeline', config: { mode: 'timeline' } } as never
  const context = { appSlug: 'people', page: 'host', filters: {} } as never
  const item = (over: Record<string, unknown>) => ({ id: String(over.id), sender: null, role: null, side: 'left', at: '2026-12-03T10:00:00Z', body: '', attachments: [], title: 'Event', icon: null, tone: null, details: null, ...over })
  const render = (data: Record<string, unknown>) => renderToStaticMarkup(createElement(TimelineView, { widget, context, data: { type: 'conversation', mode: 'timeline', name: 'Audit', truncated: false, ...data } as never }))

  it('a gutter column holds each dot (the line inside it), title / meta / clamped details in the body', () => {
    const html = render({ merged: true, items: [
      item({ id: 'a', title: 'Class withdrawn', icon: 'PowerOff', tone: 'danger', details: 'Host asked for it' }),
      item({ id: 'b', title: 'Payment recorded', tone: 'success', at: '2026-12-02T10:00:00Z' }),
    ] })
    expect(html).toContain('class="tl-list"')
    expect(html.match(/class="tl-gutter"/g)).toHaveLength(2)
    expect(html.match(/class="tl-line"/g)).toHaveLength(2)
    expect(html).toContain('data-tone="danger"')
    expect(html).toContain('data-tone="success"')
    expect(html).toContain('data-timeline-icon="PowerOff"')
    expect(html).toContain('tl-dot-plain')
    expect(html).toMatch(/data-first="true"[^>]*>|data-first=""/)
    expect(html).toContain('Class withdrawn')
    expect(html).toContain('tl-details')
    expect(html).toContain('tl-clamp')
    expect(html).toContain('data-timeline-meta')
    // The old layout drew dots outside the list (a negative left offset the card's padding clipped).
    expect(html).not.toContain('-left-[1.85rem]')
  })
  it('group_by_date: day headings and clock times', () => {
    const html = render({ merged: true, group_by_date: true, items: [item({ id: 'a', at: new Date().toISOString() }), item({ id: 'b', at: '2025-06-01T10:00:00Z' })] })
    expect(html).toContain('data-timeline-heading')
    expect(html).toContain('>Today<')
    expect(html).toMatch(/<time[^>]*>\d{2}:\d{2}<\/time>/)
  })
  it('one item: no line', () => {
    const html = render({ merged: true, items: [item({ id: 'a' })] })
    expect(html).toMatch(/data-first="true" data-last="true"|data-first="" data-last=""/)
  })
})
