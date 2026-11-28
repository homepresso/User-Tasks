/**
 * The Forms page (/fill, components/forms/forms-hub.tsx): what a person can
 * fill in or start, as sections. Pure, so the choices are testable.
 *
 * Every list is built from permission-filtered reads only:
 *  - `openable`: forms.available merged with the person's favourites
 *    (useAvailableFormsState; the server returns only forms they may open),
 *  - `favoriteIds`: home.favoriteForms (server-checked),
 *  - `submissions`: home.submissions (the person's own).
 * "Recently used" is drawn from the person's own submissions but only lists
 * forms that are still in `openable`, so a form whose access was taken away
 * never shows as something to fill in again.
 */
import { filterAvailableForms, sortAvailableForms, type AvailableForm } from '@/lib/forms/available-forms'

export interface FormsHubInput {
  openable: readonly AvailableForm[]
  favoriteIds: ReadonlySet<string>
  /** Newest first. */
  submissions: ReadonlyArray<{ form: { id: string } }>
  query?: string
  /** How many recently used forms to show (default 4). */
  recentMax?: number
}

export interface FormsHubSections {
  /** The search is on: one flat list of matches (A–Z, favourites first). */
  searching: boolean
  matches: AvailableForm[]
  favorites: AvailableForm[]
  recent: AvailableForm[]
  /** Every openable form, A–Z (favourites included, so the full list is complete). */
  all: AvailableForm[]
}

/** Forms I submitted lately (newest first, each once) that I can still open, excluding `exclude`. */
export function recentForms(
  submissions: ReadonlyArray<{ form: { id: string } }>,
  openable: readonly AvailableForm[],
  exclude: ReadonlySet<string> = new Set(),
  max = 4,
): AvailableForm[] {
  const byId = new Map(openable.map((f) => [f.id, f]))
  const out: AvailableForm[] = []
  const seen = new Set<string>()
  for (const s of submissions) {
    const id = s.form?.id
    if (!id || seen.has(id) || exclude.has(id)) continue
    seen.add(id)
    const form = byId.get(id)
    if (form) out.push(form)
    if (out.length >= max) break
  }
  return out
}

export function formsHubSections(input: FormsHubInput): FormsHubSections {
  const all = sortAvailableForms(input.openable)
  const favorites = all.filter((f) => input.favoriteIds.has(f.id))
  const query = (input.query ?? '').trim()
  if (query) {
    const matched = filterAvailableForms(all, query)
    const matches = [...matched.filter((f) => input.favoriteIds.has(f.id)), ...matched.filter((f) => !input.favoriteIds.has(f.id))]
    return { searching: true, matches, favorites: [], recent: [], all: [] }
  }
  const recent = recentForms(input.submissions, all, input.favoriteIds, input.recentMax ?? 4)
  return { searching: false, matches: [], favorites, recent, all }
}

/**
 * Drafts to offer: only for forms the person can open now (`openable`, the
 * permission-filtered list). A draft of a form whose access was taken away
 * stays saved but isn't listed (the form page would refuse it anyway).
 */
export function openableDrafts<T extends { form_id: string }>(drafts: readonly T[], openable: readonly Pick<AvailableForm, 'id'>[]): T[] {
  const ids = new Set(openable.map((f) => f.id))
  return drafts.filter((d) => ids.has(d.form_id))
}
