"use client"

import { useState } from "react"
import { Trash2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { Dialog, DialogBody, DialogContent, DialogFooter } from "@/components/ui/dialog"
import { formatRelative } from "@/lib/format/date"
import { THEME_TEMPLATES, defaultWorkspaceTheme, presetToWorkspaceTheme } from "@/lib/theme/presets"
import type { WorkspaceTheme } from "@/lib/theme/schema"
import type { SavedWorkspaceTheme } from "@/lib/services/workspace-theme"
import { DesignerSection } from "./controls"

/*
 * B2: a workspace keeps saved themes next to its applied theme
 * (saved_workspace_themes). "New theme…" starts a draft (from the current
 * draft, the platform default, a template or a saved theme); "Save as new
 * theme…" stores the draft in the library without applying it; "Load" copies
 * a saved theme into the draft — "Save for workspace" then applies it.
 */

const NAME_RE = /^[^<>{}]*$/

/** A name for a copy: "Name (copy)" (the service adds " (2)" if that is taken too). */
export function copyName(name: string): string {
  const base = name.trim() || "Untitled theme"
  return /\(copy\)$/.test(base) ? base : `${base.slice(0, 73)} (copy)`
}

export type NewThemeSource = "current" | "default" | `template:${string}` | `saved:${string}`

/** The draft a "New theme…" starts from, named, keeping the workspace's logos. */
export function startNewTheme(source: NewThemeSource, name: string, current: WorkspaceTheme, saved: readonly SavedWorkspaceTheme[]): WorkspaceTheme | null {
  let base: WorkspaceTheme | null = null
  if (source === "current") base = structuredClone(current)
  else if (source === "default") base = defaultWorkspaceTheme()
  else if (source.startsWith("template:")) base = presetToWorkspaceTheme(source.slice("template:".length))
  else if (source.startsWith("saved:")) base = saved.find((t) => t.id === source.slice("saved:".length))?.theme ?? null
  if (!base) return null
  return { ...base, meta: { ...base.meta, name: name.trim().slice(0, 80) || base.meta.name }, branding: current.branding }
}

export function NewThemeDialog({ open, onOpenChange, current, saved, onStart }: {
  open: boolean; onOpenChange: (o: boolean) => void
  current: WorkspaceTheme; saved: readonly SavedWorkspaceTheme[]
  onStart: (theme: WorkspaceTheme) => void
}) {
  const [name, setName] = useState("")
  const [source, setSource] = useState<NewThemeSource>("current")
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) { setWasOpen(open); if (open) { setName(copyName(current.meta.name)); setSource("current") } }
  const valid = name.trim().length > 0 && NAME_RE.test(name)
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" title="New theme" description="Start a new theme in the designer. Nothing changes for the workspace until you save it — save it as a new theme to keep it, or save for workspace to apply it.">
        <DialogBody className="space-y-3">
          <label className="block space-y-1"><span className="text-xs font-medium text-fg-muted">Name</span>
            <Input value={name} maxLength={80} autoFocus onChange={(e) => setName(e.target.value)} data-new-theme-name />
          </label>
          <label className="block space-y-1"><span className="text-xs font-medium text-fg-muted">Start from</span>
            <Select value={source} onChange={(e) => setSource(e.target.value as NewThemeSource)} data-new-theme-source>
              <option value="current">The theme being edited</option>
              <option value="default">The platform default</option>
              {saved.length > 0 && <optgroup label="Saved themes">{saved.map((t) => <option key={t.id} value={`saved:${t.id}`}>{t.name}</option>)}</optgroup>}
              <optgroup label="Templates">{THEME_TEMPLATES.map((t) => <option key={t.id} value={`template:${t.id}`}>{t.name}</option>)}</optgroup>
            </Select>
          </label>
          {!NAME_RE.test(name) && <p role="alert" className="text-xs text-danger">A theme name may not contain &lt;, &gt;, {"{"} or {"}"}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button disabled={!valid} onClick={() => { const t = startNewTheme(source, name, current, saved); if (t) { onStart(t); onOpenChange(false) } }} data-start-new-theme>Start theme</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function SaveAsThemeDialog({ open, onOpenChange, current, onSave }: {
  open: boolean; onOpenChange: (o: boolean) => void
  current: WorkspaceTheme
  /** Resolves to an error message, or null when saved. */
  onSave: (name: string) => Promise<string | null>
}) {
  const [name, setName] = useState("")
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [wasOpen, setWasOpen] = useState(open)
  if (open !== wasOpen) { setWasOpen(open); if (open) { setName(current.meta.name); setError(null) } }
  const valid = name.trim().length > 0 && NAME_RE.test(name)
  const save = async () => {
    setBusy(true)
    const err = await onSave(name.trim())
    setBusy(false)
    if (err) setError(err)
    else onOpenChange(false)
  }
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="md" title="Save as new theme" description="Keeps the theme you are designing as a saved theme of this workspace. It is not applied: the workspace keeps its current theme until you save for workspace.">
        <DialogBody className="space-y-2">
          <label className="block space-y-1"><span className="text-xs font-medium text-fg-muted">Name</span>
            <Input value={name} maxLength={80} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && valid) void save() }} data-save-as-name />
          </label>
          {error && <p role="alert" className="text-xs text-danger">{error}</p>}
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button loading={busy} disabled={!valid || busy} onClick={() => void save()} data-save-as-theme>Save as new theme</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** The library in the designer's rail: load a saved theme into the draft, delete one. */
export function SavedThemesSection({ themes, available, editable, onLoad, onDelete }: {
  themes: readonly SavedWorkspaceTheme[]; available: boolean; editable: boolean
  onLoad: (theme: SavedWorkspaceTheme) => void
  onDelete: (theme: SavedWorkspaceTheme) => void
}) {
  return (
    <DesignerSection title={`Saved themes${themes.length ? ` (${themes.length})` : ""}`} description="Themes kept in this workspace; load one into the designer">
      {!available ? (
        <p className="text-xs text-fg-muted">Saved themes aren’t set up in this database yet (an administrator applies migration 20270207100000).</p>
      ) : themes.length === 0 ? (
        <p className="text-xs text-fg-muted">None yet. Use “Save as new theme” to keep the theme you are designing without applying it.</p>
      ) : (
        <ul className="space-y-1.5" data-saved-themes>
          {themes.map((t) => (
            <li key={t.id} className="flex items-center gap-2 rounded-md border border-border-subtle px-2 py-1.5" data-saved-theme={t.id}>
              <span className="flex shrink-0 gap-0.5" aria-hidden>
                {[t.theme.colors.light.primary, t.theme.colors.light.sidebar, t.theme.colors.light.topbar].map((c, i) => <span key={i} className="size-3 rounded-sm border border-border-subtle" style={{ backgroundColor: c }} />)}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm text-fg">{t.name}</span>
                <span className="block text-2xs text-fg-muted">Saved {formatRelative(t.updatedAt)}</span>
              </span>
              <Button size="sm" variant="secondary" onClick={() => onLoad(t)} disabled={!editable}>Load</Button>
              {editable && <IconButton size="sm" label={`Delete ${t.name}`} icon={<Trash2 />} onClick={() => onDelete(t)} />}
            </li>
          ))}
        </ul>
      )}
    </DesignerSection>
  )
}
