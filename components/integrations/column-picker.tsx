'use client'

/**
 * The ONE level / column picker (R2), shared by the new reference wizard,
 * the object builder (columns grouped by source) and app rules' "Keep part
 * of it":
 *
 *  - <LevelPicker>: the levels of a sample (the whole response, every list
 *    with its row count, the objects on the way) as chips — click one to
 *    pick the JSON level the rows come from;
 *  - <ColumnPicker>: a checklist of fields (grouped, with type and example,
 *    select all / none), each ticked field with an editable output name,
 *    reorderable; paths not in the sample can be typed in.
 *
 * Model: lib/data-sources/result-table (levelOptions, levelFields,
 * columnNameFor).
 */

import { useMemo, useState } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, ChevronRight, List, Plus, Braces, X } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Input } from '@/components/ui/input'
import { IconButton } from '@/components/ui/icon-button'
import { columnNameFor, levelOptions, resultCellText, type PickedColumn, type ResultLevel } from '@/lib/data-sources/result-table'

export interface LevelPickerProps {
  sample: unknown
  value: string | null | undefined
  onChange: (path: string) => void
  /** Offer object levels (one record) as well as lists. */
  objects?: boolean
  label?: string
  className?: string
}

export function LevelPicker({ sample, value, onChange, objects = true, label = 'Which part of the response?', className }: LevelPickerProps) {
  const levels = useMemo(() => levelOptions(sample).filter((l) => objects || l.kind !== 'object' || l.path === ''), [sample, objects])
  if (!levels.length) return null
  const current = value ?? ''
  return (
    <div className={cn('space-y-1', className)} data-level-picker>
      <p className="text-2xs font-medium text-fg-muted">{label}</p>
      <div className="flex flex-wrap gap-1">
        {levels.map((l) => <LevelChip key={l.path || '(root)'} level={l} selected={current === l.path} onClick={() => onChange(l.path)} />)}
      </div>
    </div>
  )
}

function LevelChip({ level, selected, onClick }: { level: ResultLevel; selected: boolean; onClick: () => void }) {
  const Icon = level.kind === 'object' ? Braces : List
  return (
    <button type="button" onClick={onClick} aria-pressed={selected} title={level.label}
      className={cn('inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-2xs hover:border-primary',
        selected ? 'border-primary bg-primary-wash text-primary-text' : 'border-border text-fg')}
      data-level={level.path} data-result-part={level.path}>
      <Icon className="size-3 shrink-0" aria-hidden />
      <span className="truncate font-mono">{level.path || 'whole response'}</span>
      {level.kind !== 'object' && level.count !== undefined && <span className="num shrink-0 text-fg-muted">· {level.count} {level.kind === 'records' ? 'rows' : 'values'}</span>}
      {level.kind === 'object' && <span className="shrink-0 text-fg-muted">· one record</span>}
    </button>
  )
}

export interface ColumnField {
  path: string
  type?: string
  example?: unknown
  /** Shown instead of the path (e.g. a table column's name). */
  label?: string
}

export interface ColumnGroup {
  /** Group id (an object source's alias); absent for a single source. */
  id?: string
  label?: string
  fields: ColumnField[]
}

export interface ColumnPickerProps {
  groups: ColumnGroup[]
  value: PickedColumn[]
  onChange: (columns: PickedColumn[]) => void
  max?: number
  /** Allow typing a path that is not in the list (sources without a sample). */
  freeText?: boolean
  /** Name pattern for output names (default: letters, digits, _). */
  nameRe?: RegExp
  emptyText?: string
  className?: string
}

const key = (group: string | undefined, path: string) => `${group ?? ''}\u0001${path}`

export function ColumnPicker({ groups, value, onChange, max = 60, freeText = false, emptyText, className }: ColumnPickerProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set())
  const [typed, setTyped] = useState('')
  const [typedGroup, setTypedGroup] = useState(groups[0]?.id ?? '')
  const picked = new Map(value.map((c, i) => [key(c.group, c.path), i]))
  const names = value.map((c) => c.name)
  const full = value.length >= max
  const multi = groups.length > 1 || groups.some((g) => g.id)

  const add = (group: string | undefined, f: Pick<ColumnField, 'path' | 'type'>, list = value) => {
    if (list.length >= max || list.some((c) => c.group === group && c.path === f.path)) return list
    const taken = list.map((c) => c.name)
    let name = columnNameFor(f.path, taken)
    if (multi && group && taken.includes(columnNameFor(f.path, []))) name = columnNameFor(`${group}_${f.path}`, taken)
    return [...list, { ...(group ? { group } : {}), path: f.path, name, ...(f.type && f.type !== 'any' && f.type !== 'null' ? { type: f.type } : {}) }]
  }
  const toggle = (group: string | undefined, f: ColumnField) => {
    const at = picked.get(key(group, f.path))
    onChange(at !== undefined ? value.filter((_, i) => i !== at) : add(group, f))
  }
  const setAll = (g: ColumnGroup, on: boolean) => {
    if (!on) { onChange(value.filter((c) => (c.group ?? '') !== (g.id ?? ''))); return }
    let next = value
    for (const f of g.fields) next = add(g.id, f, next)
    onChange(next)
  }
  const move = (i: number, d: number) => {
    const j = i + d
    if (j < 0 || j >= value.length) return
    const next = [...value]
    ;[next[i], next[j]] = [next[j], next[i]]
    onChange(next)
  }
  const rename = (i: number, name: string) => onChange(value.map((c, j) => (j === i ? { ...c, name: name.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 40) } : c)))
  const dupes = new Set(names.filter((n, i) => n && names.indexOf(n) !== i))

  return (
    // A container: given room (a wide dialog), the fields sit on the left and the picked columns on the right.
    <div className={cn('@container', className)} data-column-picker>
    <div className="grid items-start gap-2 @3xl:grid-cols-2 @3xl:gap-4">
    <div className="min-w-0 space-y-2">
      {groups.every((g) => !g.fields.length) && !freeText && <p className="text-2xs text-fg-muted">{emptyText ?? 'Test to see the fields you can pick.'}</p>}
      {groups.filter((g) => g.fields.length).map((g) => {
        const gid = g.id ?? ''
        const open = !collapsed.has(gid)
        const count = value.filter((c) => (c.group ?? '') === gid).length
        return (
          <div key={gid || '(fields)'} className="rounded-md border border-border-subtle" data-column-group={gid || undefined}>
            {(multi || g.label) && (
              <div className="flex items-center gap-2 border-b border-border-subtle bg-subtle px-2 py-1">
                <button type="button" className="flex min-w-0 flex-1 items-center gap-1 text-left text-xs font-medium text-fg" aria-expanded={open}
                  onClick={() => setCollapsed((s) => { const n = new Set(s); if (n.has(gid)) n.delete(gid); else n.add(gid); return n })}>
                  {open ? <ChevronDown className="size-3.5 text-fg-muted" aria-hidden /> : <ChevronRight className="size-3.5 text-fg-muted" aria-hidden />}
                  <span className="truncate">{g.label ?? g.id}</span>
                  <span className="num text-2xs font-normal text-fg-muted">{count}/{g.fields.length}</span>
                </button>
                <button type="button" className="text-2xs text-primary-text disabled:opacity-40" disabled={full} onClick={() => setAll(g, true)}>All</button>
                <button type="button" className="text-2xs text-primary-text" onClick={() => setAll(g, false)}>None</button>
              </div>
            )}
            {open && (
              <ul className="max-h-56 @3xl:max-h-[min(50vh,28rem)] divide-y divide-border-subtle overflow-y-auto">
                {g.fields.map((f) => {
                  const on = picked.has(key(g.id, f.path))
                  return (
                    <li key={f.path}>
                      <label className={cn('flex cursor-pointer items-center gap-2 px-2 py-1 text-xs hover:bg-subtle', !on && full && 'cursor-not-allowed opacity-50')} data-result-column={f.path}>
                        <input type="checkbox" checked={on} disabled={!on && full} onChange={() => toggle(g.id, f)} aria-label={`Keep ${f.label ?? f.path}`} />
                        <code className="min-w-0 truncate font-mono text-fg">{f.label ?? f.path}</code>
                        {f.type && <span className="shrink-0 text-2xs text-fg-muted">{f.type}</span>}
                        {f.example !== undefined && <span className="ml-auto max-w-40 truncate text-2xs text-fg-subtle" title={resultCellText(f.example)}>{resultCellText(f.example, 40)}</span>}
                      </label>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>
        )
      })}

      {freeText && !full && (
        <form className="flex items-center gap-1" onSubmit={(e) => {
          e.preventDefault()
          const path = typed.trim().replace(/[^A-Za-z0-9_.[\]$@-]/g, '').slice(0, 200)
          if (!path) return
          onChange(add(multi ? typedGroup || undefined : undefined, { path }))
          setTyped('')
        }}>
          {multi && (
            <select className="h-7 rounded border border-border bg-panel px-1 text-2xs" aria-label="Source of the typed field" value={typedGroup} onChange={(e) => setTypedGroup(e.target.value)}>
              {groups.map((g) => <option key={g.id ?? ''} value={g.id ?? ''}>{g.label ?? g.id}</option>)}
            </select>
          )}
          <Input size="sm" wrapperClassName="flex-1" className="font-mono" aria-label="Add a field by its path" placeholder="Or type a field path, e.g. customer.name" value={typed} onChange={(e) => setTyped(e.target.value)} />
          <IconButton size="sm" type="submit" label="Add column" icon={<Plus />} data-add-output-column />
        </form>
      )}

    </div>
      {value.length > 0 && (
        <div className="min-w-0 space-y-1" data-picked-columns>
          <p className="text-2xs font-medium text-fg-muted">Columns, in order ({value.length}{max < 1000 ? ` of at most ${max}` : ''})</p>
          <ol className="max-w-[40rem] space-y-1">
            {value.map((c, i) => (
              <li key={key(c.group, c.path)} className="grid grid-cols-[minmax(0,1fr)_9rem_auto] items-center gap-1" data-output-column={c.name}>
                <code className="truncate font-mono text-2xs text-fg-muted" title={c.group ? `${c.group}.${c.path}` : c.path}>{c.group ? `${c.group}.` : ''}{c.path}</code>
                <Input size="sm" aria-label={`Name for ${c.path}`} value={c.name} onChange={(e) => rename(i, e.target.value)} aria-invalid={dupes.has(c.name) || !c.name || undefined} />
                <span className="flex items-center">
                  <IconButton size="sm" label="Move up" icon={<ArrowUp />} disabled={i === 0} onClick={() => move(i, -1)} />
                  <IconButton size="sm" label="Move down" icon={<ArrowDown />} disabled={i === value.length - 1} onClick={() => move(i, 1)} />
                  <IconButton size="sm" label="Remove column" icon={<X />} onClick={() => onChange(value.filter((_, j) => j !== i))} />
                </span>
              </li>
            ))}
          </ol>
          {dupes.size > 0 && <p role="alert" className="text-2xs text-danger">Two columns are called {[...dupes].map((d) => `“${d}”`).join(', ')}: names must be unique.</p>}
        </div>
      )}
    </div>
    </div>
  )
}
