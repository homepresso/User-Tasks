'use client'

import { Children, cloneElement, isValidElement, useCallback, useId, useSyncExternalStore, type ReactElement, type ReactNode } from 'react'
import { ChevronDown, Info } from 'lucide-react'
import { Popover } from '@/components/ui/popover'
import { cn } from '@/lib/utils'
import { safeLocalStorage } from '@/lib/palette-collapse'
import { isSectionOpen, loadSectionMap, saveSectionMap, sectionKey, toggleSection, type SectionMap } from '@/lib/config-sections'

/**
 * The workflow designer's config panel layout, one visual hierarchy for
 * every step:
 *
 *   ConfigSection  a titled group (uppercase semibold title on a divider,
 *                  optional icon). Collapsible: the title is a button
 *                  (aria-expanded / aria-controls), a closed section shows
 *                  a one-line summary, and the person's open / closed
 *                  choice is remembered per browser (lib/config-sections.ts).
 *   ConfigField    a field label (subordinate to the section title), the
 *                  control (label tied to it), a one-line hint, and an
 *                  optional InfoTip for the longer explanation.
 *   InfoTip        an (i) button opening a popover: the long help text and
 *                  an optional "Learn more" docs link.
 *
 * Closed sections keep their fields mounted (hidden), so nothing a field
 * holds is lost and saved config is never rewritten by opening or closing.
 */

/* ── Remembered open / closed state ──────────────────────────────────── */

const EMPTY: SectionMap = {}
let sectionMap: SectionMap = EMPTY
let sectionMapLoaded = false
const listeners = new Set<() => void>()

function readMap(): SectionMap {
  if (!sectionMapLoaded && typeof window !== 'undefined') {
    sectionMap = loadSectionMap(safeLocalStorage())
    sectionMapLoaded = true
  }
  return sectionMap
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function writeMap(next: SectionMap) {
  sectionMap = next
  sectionMapLoaded = true
  saveSectionMap(safeLocalStorage(), next)
  for (const l of listeners) l()
}

/** [open, toggle] for one section; server render and first paint use the default. */
export function useSectionOpen(key: string, defaultOpen: boolean): [boolean, () => void] {
  const map = useSyncExternalStore(subscribe, readMap, () => EMPTY)
  const open = isSectionOpen(map, key, defaultOpen)
  const toggle = useCallback(() => writeMap(toggleSection(readMap(), key, defaultOpen)), [key, defaultOpen])
  return [open, toggle]
}

/* ── Classes shared by panels that lay out their own rows ─────────────── */

/** A field label: subordinate to a section title, stronger than a hint. */
export const configLabelClass = 'mb-1.5 block text-xs font-medium text-fg'
/** A one-line hint under a control. */
export const configHintClass = 'mt-1 text-2xs text-fg-muted'
/** Section title text (also used by panels that draw a static heading). */
export const configSectionTitleClass = 'text-2xs font-semibold uppercase tracking-[0.08em] text-fg'

/* ── ConfigSection ────────────────────────────────────────────────────── */

export interface ConfigSectionProps {
  /** Stable id, e.g. "assignment" (also the storage key with `scope`). */
  id: string
  /** Usually the node type, so the same section id on two step types is remembered separately. */
  scope?: string
  title: ReactNode
  icon?: ReactNode
  /** Shown under the title while the section is closed. */
  summary?: ReactNode
  /** Default true; false for a fixed section (title only, always open). */
  collapsible?: boolean
  defaultOpen?: boolean
  /** Content at the right of the title row (an InfoTip, a count). */
  aside?: ReactNode
  /** No divider above (the first section under the step header). */
  first?: boolean
  className?: string
  children: ReactNode
}

export function ConfigSection({ id, scope, title, icon, summary, collapsible = true, defaultOpen = true, aside, first, className, children }: ConfigSectionProps) {
  const auto = useId()
  const [storedOpen, toggle] = useSectionOpen(sectionKey(scope, id), defaultOpen)
  const open = collapsible ? storedOpen : true
  const titleId = `cs${auto}-title`
  const bodyId = `cs${auto}-body`
  const summaryId = `cs${auto}-summary`
  const showSummary = !open && summary != null && summary !== ''
  const titleContent = (
    <>
      {icon != null && <span className="inline-flex shrink-0 text-fg-muted [&>svg]:size-3.5" aria-hidden="true">{icon}</span>}
      <span id={titleId} className={cn('min-w-0 flex-1 truncate', configSectionTitleClass)}>{title}</span>
    </>
  )
  return (
    <section
      aria-labelledby={titleId}
      data-config-section={id}
      data-open={open ? 'true' : 'false'}
      className={cn(!first && 'border-t border-border pt-3', className)}
    >
      <div className="flex items-start gap-1.5">
        <h4 className="m-0 min-w-0 flex-1">
          {collapsible ? (
            <button
              type="button"
              onClick={toggle}
              aria-expanded={open}
              aria-controls={bodyId}
              aria-labelledby={titleId}
              aria-describedby={showSummary ? summaryId : undefined}
              data-config-section-toggle={id}
              className="group flex w-full min-w-0 flex-col items-stretch gap-0.5 rounded-sm py-0.5 text-left"
            >
              <span className="flex min-w-0 items-center gap-1.5">
                {titleContent}
                <ChevronDown aria-hidden="true" className={cn('size-3.5 shrink-0 text-fg-muted transition-transform duration-[var(--ds-dur-fast)] ease-[var(--ds-ease-standard)] group-hover:text-fg', !open && '-rotate-90')} />
              </span>
              {showSummary && (
                <span id={summaryId} className={cn('block truncate text-2xs font-normal normal-case tracking-normal text-fg-muted', icon != null && 'pl-5')} data-config-section-summary="">
                  {summary}
                </span>
              )}
            </button>
          ) : (
            <span className="flex min-w-0 items-center gap-1.5 py-0.5">{titleContent}</span>
          )}
        </h4>
        {aside != null && <div className="flex shrink-0 items-center pt-0.5">{aside}</div>}
      </div>
      <div id={bodyId} hidden={!open} className="mt-3 space-y-4" data-config-section-body="">
        {children}
      </div>
    </section>
  )
}

/* ── InfoTip ──────────────────────────────────────────────────────────── */

/** An (i) button with the longer explanation (and a docs link) in a popover. */
export function InfoTip({ label, children, learnMoreHref, className }: {
  /** What the tip is about: "About Queue behaviour". */
  label: string
  children: ReactNode
  learnMoreHref?: string
  className?: string
}) {
  return (
    <Popover
      width={280}
      aria-label={label}
      trigger={(p) => (
        <button
          type="button"
          {...p}
          aria-label={label}
          data-info-tip=""
          className={cn('inline-flex size-4 shrink-0 items-center justify-center rounded-full align-middle text-fg-muted hover:text-fg', className)}
        >
          <Info className="size-3.5" aria-hidden="true" />
        </button>
      )}
    >
      <div className="space-y-2 text-xs leading-relaxed text-fg">
        {children}
        {learnMoreHref && (
          <p>
            <a href={learnMoreHref} target="_blank" rel="noopener noreferrer" className="font-medium text-primary-text underline-offset-4 hover:underline">
              Learn more
            </a>
          </p>
        )}
      </div>
    </Popover>
  )
}

/* ── ConfigField ──────────────────────────────────────────────────────── */

export interface ConfigFieldProps {
  label: ReactNode
  /** One line under the control. Longer explanations go in `info`. */
  hint?: ReactNode
  /** Popover text behind an (i) next to the label. */
  info?: ReactNode
  learnMoreHref?: string
  optional?: boolean
  /**
   * How the label names the control:
   *  - "id" (default): the single child gets an id and the label's htmlFor (inputs, selects)
   *  - "aria": the single child gets `ariaLabel` (VariableInput)
   *  - "group": the children sit in role=group named by the label (pickers, rows of controls)
   */
  bind?: 'id' | 'aria' | 'group'
  /** Content at the right of the label row. */
  aside?: ReactNode
  className?: string
  children: ReactNode
}

function plainText(node: ReactNode): string {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(plainText).join('')
  if (isValidElement(node)) return plainText((node.props as { children?: ReactNode }).children)
  return ''
}

export function ConfigField({ label, hint, info, learnMoreHref, optional, bind = 'id', aside, className, children }: ConfigFieldProps) {
  const auto = useId()
  const controlId = `cf${auto}`
  const labelId = `${controlId}-label`
  const hintId = `${controlId}-hint`
  const labelText = plainText(label)

  let body: ReactNode = children
  const only = Children.count(children) === 1 && isValidElement(children) ? (children as ReactElement<Record<string, unknown>>) : null
  if (only && bind === 'id') {
    const props = only.props
    const describedBy = [props['aria-describedby'] as string | undefined, hint ? hintId : undefined].filter(Boolean).join(' ') || undefined
    body = cloneElement(only, { id: (props.id as string | undefined) ?? controlId, 'aria-describedby': describedBy })
  } else if (only && bind === 'aria') {
    body = cloneElement(only, { ariaLabel: (only.props.ariaLabel as string | undefined) ?? labelText })
  }
  const boundId = only && bind === 'id' ? ((only.props.id as string | undefined) ?? controlId) : undefined

  return (
    <div className={className} data-config-field="">
      <div className="mb-1.5 flex items-center gap-1.5">
        {boundId ? (
          <label id={labelId} htmlFor={boundId} className="text-xs font-medium text-fg">{label}</label>
        ) : (
          <span id={labelId} className="text-xs font-medium text-fg">{label}</span>
        )}
        {optional && <span className="text-2xs text-fg-muted">Optional</span>}
        {info != null && <InfoTip label={`About ${labelText || 'this setting'}`} learnMoreHref={learnMoreHref}>{info}</InfoTip>}
        {aside != null && <span className="ml-auto flex items-center">{aside}</span>}
      </div>
      {bind === 'group' || !only ? (
        <div role="group" aria-labelledby={labelId} aria-describedby={hint ? hintId : undefined}>{body}</div>
      ) : body}
      {hint != null && hint !== '' && <p id={hintId} className={configHintClass}>{hint}</p>}
    </div>
  )
}

/** A one-line hint not tied to a single field. */
export function ConfigHint({ children, className }: { children: ReactNode; className?: string }) {
  return <p className={cn('text-2xs text-fg-muted', className)}>{children}</p>
}

/* ── ConfigOutputs ────────────────────────────────────────────────────── */

/**
 * The variables a step sets for later steps, as a closed "Outputs" section
 * whose summary lists them: replaces the grey "Return variables" boxes.
 */
export function ConfigOutputs({ scope, items, note }: {
  scope?: string
  items: Array<{ name: string; description?: ReactNode }>
  note?: ReactNode
}) {
  if (items.length === 0) return null
  return (
    <ConfigSection id="outputs" scope={scope} title="Outputs" defaultOpen={false}
      summary={items.map((i) => `{{${i.name}}}`).join(', ')}>
      <ul className="space-y-1 text-2xs text-fg-muted" data-config-outputs="">
        {items.map((i) => (
          <li key={i.name}>
            <code className="font-mono text-primary-text">{`{{${i.name}}}`}</code>
            {i.description != null && <> · {i.description}</>}
          </li>
        ))}
      </ul>
      {note != null && <ConfigHint>{note}</ConfigHint>}
    </ConfigSection>
  )
}
