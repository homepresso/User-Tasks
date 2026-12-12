/**
 * Small layout / design edits to a form (pure): move a field, set a row's or
 * a section's columns, a field's width, relabel, group fields into a
 * section, patch the theme or header by key — without resending the fields,
 * the layout or the theme. The grid operations are the designer's own
 * (lib/forms/layout.ts, pages.ts); the result is saved by the same path as
 * forms_update / a draft save (lib/services/form-patch.ts), which validates
 * and normalises it.
 */

import { isPlainObject } from '@/lib/utils/guards'
import {
  MAX_FORM_COLUMNS, defaultFormLayout, findCell, isPaged, normalizeFormLayout, pageGrid, placeField, placeFieldInSection,
  rowTag, setCellSpan, setRowColumns, withPageGrid, FORM_PAGE_ICONS,
  type FormCell, type FormLayout, type FormPageIcon, type FormRow, type FormSection,
} from './layout'
import { moveFieldToPage, updatePage } from './pages'
import { sectionKeyFromTitle, sectionKeyProblem } from './sections'
import { FormThemeOverridesSchema, formatFormThemeIssues, type FormThemeOverrides } from './form-theme'
import { DEFAULT_FORM_BUTTONS } from './buttons'

export class FormPatchError extends Error {
  constructor(message: string, readonly opIndex?: number) {
    super(opIndex === undefined ? message : `ops[${opIndex}]: ${message}`)
    this.name = 'FormPatchError'
  }
}

export interface FormContent { fields: unknown[]; layout: unknown; theme: unknown; buttons: unknown; header: unknown }
export type FormPart = 'fields' | 'layout' | 'theme' | 'buttons' | 'header'

type SectionProps = { title?: string; description?: string | null; style?: 'bordered' | 'plain'; collapsible?: boolean; collapsed?: boolean; optional?: boolean }

export type FormPatchOp =
  | { op: 'move_field'; key: string; before?: string; after?: string; new_row?: boolean; section?: string; page?: string }
  | { op: 'set_columns'; columns: number; key?: string; section?: string }
  | { op: 'set_span'; key: string; span: number }
  | { op: 'update_field'; key: string; set?: Record<string, unknown>; unset?: string[] }
  | ({ op: 'add_section'; key?: string; title: string; field_keys: string[]; columns?: number } & SectionProps)
  | ({ op: 'update_section'; key: string } & SectionProps)
  | { op: 'remove_section'; key: string }
  | { op: 'update_page'; id: string; title?: string; description?: string | null; icon?: string | null }
  | { op: 'theme'; set?: Record<string, unknown>; unset?: string[]; use?: 'workspace'; theme_id?: string }
  | { op: 'header'; set?: Record<string, unknown>; unset?: string[] }
  | { op: 'update_button'; id: string; set?: Record<string, unknown>; unset?: string[] }

export interface FormPatchResult {
  /** Only the parts that changed. */
  content: Partial<FormContent>
  changed: FormPart[]
  applied: string[]
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const clampCols = (n: number) => Math.min(MAX_FORM_COLUMNS, Math.max(1, Math.floor(n)))

function cloneRows(rows: FormRow[]): FormRow[] {
  return rows.map((row) => ({ columns: row.columns, cells: row.cells.map((c) => ({ ...c })), ...rowTag(row) }))
}

/** Cells packed left to right into rows of `columns` (spans clamped), tagged with `section`. */
function packRows(cells: FormCell[], columns: number, section?: string): FormRow[] {
  const rows: FormRow[] = []
  let current: FormRow | null = null
  for (const cell of cells) {
    const span = Math.min(Math.max(1, cell.span), columns)
    if (!current || current.cells.reduce((s, c) => s + c.span, 0) + span > columns) {
      current = { columns, cells: [], ...(section ? { section } : {}) }
      rows.push(current)
    }
    current.cells.push({ field_key: cell.field_key, span })
  }
  return rows
}

/** Deep merge for theme / header patches: objects merge, everything else (arrays included) replaces. */
function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base }
  for (const [k, v] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(k)) continue
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k] as Record<string, unknown>, v) : v
  }
  return out
}

/** Remove a dot path (`colors.light.accent`); empty parent objects go too. */
function unsetPath(obj: Record<string, unknown>, path: string): Record<string, unknown> {
  const [head, ...rest] = path.split('.')
  if (!head || FORBIDDEN_KEYS.has(head) || !(head in obj)) return obj
  const out = { ...obj }
  if (!rest.length) { delete out[head]; return out }
  if (!isPlainObject(out[head])) return obj
  const inner = unsetPath(out[head] as Record<string, unknown>, rest.join('.'))
  if (Object.keys(inner).length) out[head] = inner
  else delete out[head]
  return out
}

function patchObject(base: Record<string, unknown>, set: Record<string, unknown> | undefined, unset: string[] | undefined): Record<string, unknown> {
  let out = set ? deepMerge(base, set) : { ...base }
  for (const path of unset ?? []) out = unsetPath(out, path)
  return out
}

const keysOf = (set?: Record<string, unknown>, unset?: string[]) => [...Object.keys(set ?? {}), ...(unset ?? []).map((k) => `-${k}`)]

/**
 * Apply ops in order (later ops see earlier ones). `savedThemeOverrides`:
 * the overrides of the saved theme the form uses (a theme set / unset on a
 * form using a saved theme starts from a copy of it).
 */
export function applyFormPatch(content: FormContent, ops: FormPatchOp[], options: { savedThemeOverrides?: FormThemeOverrides | null } = {}): FormPatchResult {
  if (!Array.isArray(ops) || !ops.length) throw new FormPatchError('ops must list at least one change')
  let fields = Array.isArray(content.fields) ? content.fields.slice() as Record<string, unknown>[] : []
  const fieldKeys = () => fields.map((f) => String(f?.key ?? ''))
  let layout: FormLayout | null = null
  const L = (): FormLayout => (layout ??= normalizeFormLayout(content.layout, fieldKeys()) ?? defaultFormLayout(fieldKeys()))
  let theme: unknown = content.theme
  let header: unknown = content.header
  let buttons: unknown = content.buttons
  const changed = new Set<FormPart>()
  const applied: string[] = []

  const fieldIndex = (key: string, i: number) => {
    const at = fields.findIndex((f) => f?.key === key)
    if (at < 0) throw new FormPatchError(`no field with key "${key}"`, i)
    return at
  }
  const labelOf = (key: string) => {
    const f = fields.find((x) => x?.key === key)
    return f?.label ? `“${String(f.label)}”` : `“${key}”`
  }
  const cellOf = (key: string, i: number) => {
    fieldIndex(key, i)
    const at = findCell(L(), key)
    if (!at) throw new FormPatchError(`field "${key}" is not on the form's grid`, i)
    return at
  }
  const sectionsOf = (): FormSection[] => L().sections ?? []
  /** The page a section's rows are on (null: a single-page form). */
  const sectionPage = (key: string): string | null => {
    const l = L()
    return isPaged(l) ? l.pages.find((p) => p.rows.some((r) => r.section === key))?.id ?? null : null
  }
  const requireSection = (key: string, i: number) => {
    const s = sectionsOf().find((x) => x.key === key)
    if (!s) throw new FormPatchError(`no section with key "${key}"${sectionsOf().length ? ` (sections: ${sectionsOf().map((x) => x.key).join(', ')})` : ''}`, i)
    return s
  }
  /** Take a field out of its grid; returns its span. */
  const takeOut = (key: string, i: number): { span: number; page: string | null } => {
    const at = cellOf(key, i)
    const page = at.page ?? null
    const grid = pageGrid(L(), page)
    const rows = cloneRows(grid.rows)
    const [cell] = rows[at.row].cells.splice(at.index, 1)
    layout = withPageGrid(L(), page, { rows })
    return { span: cell.span, page }
  }
  /** Onto `page` first (paged forms), keeping the rest of the layout. */
  const ontoPage = (key: string, page: string | null | undefined) => {
    const l = L()
    if (!isPaged(l) || !page) return
    const at = findCell(l, key)
    if (at?.page !== page) layout = moveFieldToPage(l, key, page)
  }
  const markLayout = () => changed.add('layout')

  ops.forEach((op, i) => {
    if (!isPlainObject(op)) throw new FormPatchError('each op must be an object', i)
    switch (op.op) {
      case 'move_field': {
        const targets = [op.before, op.after, op.section].filter((t) => t !== undefined)
        if (targets.length > 1) throw new FormPatchError('give one of before, after or section', i)
        if (!targets.length && !op.page) throw new FormPatchError('give before, after, section or page', i)
        cellOf(op.key, i)
        if (op.before !== undefined || op.after !== undefined) {
          const ref = (op.before ?? op.after)!
          if (ref === op.key) throw new FormPatchError('a field cannot move next to itself', i)
          const refAt = cellOf(ref, i)
          ontoPage(op.key, refAt.page)
          const { span, page } = takeOut(op.key, i)
          const grid = pageGrid(L(), page)
          const at = findCell(grid, ref)!
          if (op.new_row) {
            const rows = cloneRows(grid.rows)
            rows.splice(op.before !== undefined ? at.row : at.row + 1, 0, { columns: 1, cells: [{ field_key: op.key, span: 1 }], ...rowTag(grid.rows[at.row]) })
            layout = withPageGrid(L(), page, { rows })
          } else {
            layout = withPageGrid(L(), page, placeField(grid, op.key, at.row, op.before !== undefined ? at.index : at.index + 1, span))
          }
          applied.push(`Moved ${labelOf(op.key)} ${op.before !== undefined ? 'before' : 'after'} ${labelOf(ref)}${op.new_row ? ' (own row)' : ''}`)
        } else if (op.section !== undefined) {
          requireSection(op.section, i)
          const page = sectionPage(op.section)
          ontoPage(op.key, page)
          const grid = pageGrid(L(), page)
          layout = withPageGrid(L(), page, placeFieldInSection(grid, op.key, op.section))
          applied.push(`Moved ${labelOf(op.key)} into section “${op.section}”`)
        } else {
          const l = L()
          if (!isPaged(l)) throw new FormPatchError('page needs a form with steps or tabs', i)
          if (!l.pages.some((p) => p.id === op.page)) throw new FormPatchError(`no page with id "${op.page}" (pages: ${l.pages.map((p) => p.id).join(', ')})`, i)
          layout = moveFieldToPage(l, op.key, op.page!)
          applied.push(`Moved ${labelOf(op.key)} to page “${op.page}”`)
        }
        markLayout()
        break
      }
      case 'set_columns': {
        if (typeof op.columns !== 'number' || !Number.isFinite(op.columns)) throw new FormPatchError('columns must be 1-4', i)
        const columns = clampCols(op.columns)
        if ((op.key === undefined) === (op.section === undefined)) throw new FormPatchError('give key (that field\'s row) or section (every row of it)', i)
        if (op.key !== undefined) {
          const at = cellOf(op.key, i)
          const page = at.page ?? null
          layout = withPageGrid(L(), page, setRowColumns(pageGrid(L(), page), at.row, columns))
          applied.push(`Set the row of ${labelOf(op.key)} to ${columns} column${columns === 1 ? '' : 's'}`)
        } else {
          requireSection(op.section!, i)
          const page = sectionPage(op.section!)
          const grid = pageGrid(L(), page)
          const first = grid.rows.findIndex((r) => r.section === op.section)
          const cells = grid.rows.filter((r) => r.section === op.section).flatMap((r) => r.cells)
          const rest = cloneRows(grid.rows).filter((r) => r.section !== op.section)
          const packed = packRows(cells, columns, op.section)
          rest.splice(first, 0, ...(packed.length ? packed : [{ columns, cells: [], section: op.section }]))
          layout = withPageGrid(L(), page, { rows: rest })
          applied.push(`Set section “${op.section}” to ${columns} column${columns === 1 ? '' : 's'}`)
        }
        markLayout()
        break
      }
      case 'set_span': {
        const at = cellOf(op.key, i)
        if (typeof op.span !== 'number' || !Number.isFinite(op.span)) throw new FormPatchError('span must be a number of columns', i)
        // On the field's own grid, so the rest of the layout (sections, rules, pages) is kept.
        layout = withPageGrid(L(), at.page ?? null, setCellSpan(pageGrid(L(), at.page ?? null), op.key, op.span))
        const after = findCell(L(), op.key)
        const row = pageGrid(L(), at.page ?? null).rows[after!.row]
        const span = row.cells[after!.index].span
        applied.push(`Set ${labelOf(op.key)} to span ${span} of ${row.columns} column${row.columns === 1 ? '' : 's'}${span < Math.floor(op.span) ? ' (the row has no more room: widen the row with set_columns)' : ''}`)
        markLayout()
        break
      }
      case 'update_field': {
        const at = fieldIndex(op.key, i)
        if (!op.set && !op.unset?.length) throw new FormPatchError('update_field needs set or unset', i)
        if (op.set !== undefined && !isPlainObject(op.set)) throw new FormPatchError('set must be an object', i)
        const blocked = [...Object.keys(op.set ?? {}), ...(op.unset ?? [])].find((k) => k === 'key' || k === 'type' || FORBIDDEN_KEYS.has(k.split('.')[0]))
        if (blocked) throw new FormPatchError(`"${blocked}" cannot be changed here (a field's key and type stay; use forms_update to replace a field)`, i)
        fields = fields.slice()
        fields[at] = patchObject(fields[at] ?? {}, op.set, op.unset)
        changed.add('fields')
        applied.push(`Changed ${labelOf(op.key)}: ${keysOf(op.set, op.unset).join(', ')}`)
        break
      }
      case 'add_section': {
        if (!String(op.title ?? '').trim()) throw new FormPatchError('title is required', i)
        if (!Array.isArray(op.field_keys) || !op.field_keys.length) throw new FormPatchError('field_keys lists the fields to group', i)
        const taken = [...fieldKeys(), ...sectionsOf().map((s) => s.key)]
        const key = op.key ?? sectionKeyFromTitle(op.title, taken)
        const problem = sectionKeyProblem(key, fieldKeys(), sectionsOf().map((s) => s.key))
        if (problem) throw new FormPatchError(problem, i)
        const keys = [...new Set(op.field_keys)]
        const firstAt = cellOf(keys[0], i)
        const page = firstAt.page ?? null
        for (const k of keys.slice(1)) { cellOf(k, i); ontoPage(k, page ?? undefined) }
        // Where the section goes: the first field's row (after the section that row is in, if any).
        const before = pageGrid(L(), page)
        const startAt = findCell(before, keys[0])!
        const host = before.rows[startAt.row].section
        let insertAt = startAt.row
        if (host) before.rows.forEach((r, j) => { if (r.section === host) insertAt = j + 1 })
        const spans = new Map<string, number>()
        const rows = cloneRows(before.rows).map((r) => ({ ...r, cells: r.cells.filter((c) => { if (keys.includes(c.field_key)) { spans.set(c.field_key, c.span); return false } return true }) }))
        const columns = clampCols(op.columns ?? 1)
        const packed = packRows(keys.map((k) => ({ field_key: k, span: spans.get(k) ?? 1 })), columns, key)
        const out: FormRow[] = []
        rows.forEach((row, j) => {
          if (j === insertAt) out.push(...packed)
          // A row the move emptied goes (it held only grouped fields).
          if (row.cells.length || before.rows[j].cells.length === 0) out.push(row)
        })
        if (insertAt >= rows.length) out.push(...packed)
        layout = withPageGrid(L(), page, { rows: out })
        const section: FormSection = { key, title: String(op.title).trim() }
        if (op.description) section.description = op.description
        if (op.style === 'plain') section.style = 'plain'
        if (op.collapsible) section.collapsible = true
        if (op.collapsible && op.collapsed) section.collapsed = true
        if (op.optional) section.optional = true
        layout = { ...L(), sections: [...sectionsOf(), section] }
        applied.push(`Added section “${section.title}” (key ${key}) with ${keys.length} field${keys.length === 1 ? '' : 's'}${columns > 1 ? ` in ${columns} columns` : ''}`)
        markLayout()
        break
      }
      case 'update_section': {
        const current = requireSection(op.key, i)
        const next: FormSection = { ...current }
        if (op.title !== undefined) { if (!op.title.trim()) throw new FormPatchError('title cannot be empty', i); next.title = op.title.trim() }
        if (op.description !== undefined) { if (op.description) next.description = op.description; else delete next.description }
        if (op.style !== undefined) { if (op.style === 'plain') next.style = 'plain'; else delete next.style }
        for (const flag of ['collapsible', 'collapsed', 'optional'] as const) {
          if (op[flag] === undefined) continue
          if (op[flag]) next[flag] = true
          else delete next[flag]
        }
        if (!next.collapsible) delete next.collapsed
        layout = { ...L(), sections: sectionsOf().map((s) => (s.key === op.key ? next : s)) }
        applied.push(`Changed section “${next.title}”`)
        markLayout()
        break
      }
      case 'remove_section': {
        const current = requireSection(op.key, i)
        const strip = (rows: FormRow[]) => rows.map((r) => (r.section === op.key ? { columns: r.columns, cells: r.cells.map((c) => ({ ...c })) } : r))
        const l = L()
        layout = isPaged(l) ? { ...l, pages: l.pages.map((p) => ({ ...p, rows: strip(p.rows) })) } : { ...l, rows: strip(l.rows) }
        layout = { ...L(), sections: sectionsOf().filter((s) => s.key !== op.key) }
        applied.push(`Removed section “${current.title}” (its fields stay)`)
        markLayout()
        break
      }
      case 'update_page': {
        const l = L()
        if (!isPaged(l) || !l.pages.some((p) => p.id === op.id)) throw new FormPatchError(`no page with id "${op.id}"`, i)
        const patch: Record<string, unknown> = {}
        if (op.title !== undefined) { if (!op.title.trim()) throw new FormPatchError('title cannot be empty', i); patch.title = op.title.trim() }
        if (op.description !== undefined) patch.description = op.description || undefined
        if (op.icon !== undefined) {
          if (op.icon && !FORM_PAGE_ICONS.includes(op.icon as FormPageIcon)) throw new FormPatchError(`icon is one of ${FORM_PAGE_ICONS.join(', ')}`, i)
          patch.icon = op.icon || undefined
        }
        layout = updatePage(l, op.id, patch)
        applied.push(`Changed page “${op.id}”`)
        markLayout()
        break
      }
      case 'theme': {
        if (op.use === 'workspace') {
          if (op.set || op.unset?.length || op.theme_id) throw new FormPatchError('use "workspace" takes no set / unset / theme_id', i)
          theme = { source: 'workspace' }
          applied.push('Theme: the workspace theme')
        } else if (op.theme_id) {
          if (op.set || op.unset?.length) throw new FormPatchError('theme_id takes no set / unset (patch the saved theme with form_themes_update)', i)
          theme = { source: 'saved', theme_id: op.theme_id }
          applied.push('Theme: a saved theme')
        } else {
          if (!op.set && !op.unset?.length) throw new FormPatchError('theme needs set, unset, use or theme_id', i)
          if (op.set !== undefined && !isPlainObject(op.set)) throw new FormPatchError('set must be an object (theme overrides)', i)
          const ref = isPlainObject(theme) ? theme : { source: 'workspace' }
          const base: Record<string, unknown> = ref.source === 'custom' && isPlainObject(ref.overrides) ? ref.overrides
            : ref.source === 'saved' ? { ...(options.savedThemeOverrides ?? {}) } : {}
          const overrides = patchObject(base, op.set, op.unset)
          const parsed = FormThemeOverridesSchema.safeParse(overrides)
          if (!parsed.success) throw new FormPatchError(`invalid theme: ${formatFormThemeIssues(parsed.error)}`, i)
          theme = { source: 'custom', overrides }
          applied.push(`Theme: ${keysOf(op.set, op.unset).join(', ')}${ref.source === 'saved' ? ' (now a custom copy of the saved theme)' : ''}`)
        }
        changed.add('theme')
        break
      }
      case 'header': {
        if (!op.set && !op.unset?.length) throw new FormPatchError('header needs set or unset', i)
        if (op.set !== undefined && !isPlainObject(op.set)) throw new FormPatchError('set must be an object', i)
        header = patchObject(isPlainObject(header) ? header : { enabled: true, image: 'none' }, op.set, op.unset)
        changed.add('header')
        applied.push(`Header: ${keysOf(op.set, op.unset).join(', ')}`)
        break
      }
      case 'update_button': {
        if (!op.set && !op.unset?.length) throw new FormPatchError('update_button needs set or unset', i)
        if (op.set !== undefined && !isPlainObject(op.set)) throw new FormPatchError('set must be an object', i)
        if ([...Object.keys(op.set ?? {}), ...(op.unset ?? [])].some((k) => k === 'id')) throw new FormPatchError('a button\'s id stays', i)
        const list = (Array.isArray(buttons) ? buttons : DEFAULT_FORM_BUTTONS).map((b) => ({ ...b })) as Record<string, unknown>[]
        const at = list.findIndex((b) => b.id === op.id)
        if (at < 0) throw new FormPatchError(`no button with id "${op.id}" (buttons: ${list.map((b) => String(b.id)).join(', ')})`, i)
        list[at] = patchObject(list[at], op.set, op.unset)
        buttons = list
        changed.add('buttons')
        applied.push(`Button “${String(list[at].label ?? op.id)}”: ${keysOf(op.set, op.unset).join(', ')}`)
        break
      }
      default:
        throw new FormPatchError(`unknown op "${(op as { op?: unknown }).op}"`, i)
    }
  })

  const out: Partial<FormContent> = {}
  if (changed.has('fields')) out.fields = fields
  if (changed.has('layout')) out.layout = layout
  if (changed.has('theme')) out.theme = theme
  if (changed.has('header')) out.header = header
  if (changed.has('buttons')) out.buttons = buttons
  return { content: out, changed: [...changed], applied }
}
