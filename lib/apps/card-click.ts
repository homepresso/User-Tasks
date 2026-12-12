/**
 * What a card click carries to app rules (card_view, Kanban table cards):
 *
 *  - event.row.<column>  the record as text: the template's values and, from
 *                        the server, the record's other columns (Card.row:
 *                        every column for table / report / instance sources;
 *                        for API references the keys rules read and
 *                        click_fields), plus id;
 *  - event.card.<key>    the same record, then what the card shows:
 *                        id, key (the clicked value), title, subtitle,
 *                        description, image, badge, footer, and for each
 *                        template field <field key>_text (the value as
 *                        formatted on the card, e.g. "$12,000").
 *
 * The card's own outputs win over a column of the same name in event.card;
 * event.row keeps the raw column.
 */

/** The parts of a card (lib/services/app-card-sources.ts Card) a click reads. */
export interface ClickedCard {
  id: string
  title: string
  subtitle?: string | null
  description?: string | null
  image?: string | null
  badge?: string | null
  footer?: string | null
  fields?: ReadonlyArray<{ value: string }>
  values: Record<string, string>
  row?: Record<string, string>
}

/** The keys every card click carries in event.card (besides the record's columns). */
export const CARD_EVENT_KEYS = ['id', 'key', 'title', 'subtitle', 'description', 'image', 'badge', 'footer'] as const

/** event.row: the clicked record's columns as text. */
export function cardRowRecord(card: ClickedCard): Record<string, string> {
  return { ...(card.row ?? {}), ...card.values, id: card.id }
}

/** event.card: the record, then the card's own outputs (`fieldKeys`: the template's field keys, in order). */
export function cardEventRecord(card: ClickedCard, key: string | null, fieldKeys: ReadonlyArray<string> = []): Record<string, string> {
  const out: Record<string, string> = { ...cardRowRecord(card) }
  const set = (k: string, v: string | null | undefined) => { if (v !== null && v !== undefined && v !== '') out[k] = v }
  set('title', card.title)
  set('subtitle', card.subtitle)
  set('description', card.description)
  set('image', card.image)
  set('badge', card.badge)
  set('footer', card.footer)
  ;(card.fields ?? []).forEach((f, i) => { const k = fieldKeys[i]; if (k) set(`${k}_text`, f.value) })
  out.id = card.id
  out.key = key ?? card.id
  return out
}

/** Controls inside a card that keep their own click (actions, links, menus, inputs): a click on them doesn't click the card. */
export const CARD_INNER_CONTROLS = 'button, a[href], input, select, textarea, summary, label, [role="button"], [role="link"], [role="menu"], [role="menuitem"], [role="checkbox"], [role="switch"], [data-card-stop]'

/** Did this click start on a control inside the card (not the card itself)? */
export function fromInnerControl(target: unknown, card: unknown): boolean {
  const el = target as { closest?: (s: string) => unknown } | null
  const hit = el && typeof el.closest === 'function' ? el.closest(CARD_INNER_CONTROLS) : null
  if (!hit || hit === card) return false
  const c = card as { contains?: (n: unknown) => boolean } | null
  return typeof c?.contains === 'function' ? c.contains(hit) : true
}

/** The card's keyboard: Enter / Space on the focused card (not on a control inside it) clicks it. */
export function cardKeyActivates(key: string, target: unknown, card: unknown): boolean {
  return (key === 'Enter' || key === ' ') && target === card
}
