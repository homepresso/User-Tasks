"use client"

import { useMemo, useState, type KeyboardEvent } from "react"
import { ArrowDown, ArrowRightLeft, ArrowUp, Copy, Lock, Plus, Trash2 } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { SearchInput } from "@/components/ui/input"
import { Select } from "@/components/ui/select"
import { RULE_CATEGORIES, groupRules, moveWithinGroup, ruleGroupKey, type PhraseCtx, type RuleCategory } from "@/lib/apps/button-rule-links"
import { newRuleId, type AppRule, type RuleTrigger } from "@/lib/apps/rules"
import { cn } from "@/lib/utils"
import { RuleSentence } from "./rule-sentence"

/**
 * The Rules dialog's list (lib/apps/button-rule-links.ts): rules grouped by
 * what triggers them ("When “Approve” is clicked"), searchable and
 * filterable by kind (Buttons, Clicks, Page…), each read as a sentence.
 * Arrow keys move between rules. Rules a widget's own settings imply
 * (older button steps, row actions, reply boxes) are listed read-only at the
 * end. Selection keys: a rule's id, or "derived:<id>".
 */

export const DERIVED_KEY = "derived:"

/** Quick starts of an empty list: the usual first rules. */
const STARTERS: Array<{ trigger: RuleTrigger; label: string }> = [
  { trigger: "button_click", label: "When a button is clicked" },
  { trigger: "row_click", label: "When a row is clicked" },
  { trigger: "page_loaded", label: "When the page loads" },
  { trigger: "filter_changed", label: "When a filter changes" },
]

/** The trigger a new rule starts with, from the kind being shown. */
export function defaultTriggerFor(category: RuleCategory): RuleTrigger {
  return category === "buttons" ? "button_click" : category === "clicks" ? "row_click" : category === "data" ? "form_submitted" : "page_loaded"
}

export function RulesList({ rules, derived, ctx, selected, onSelect, onChange, onAdd, canAdd }: {
  rules: AppRule[]
  /** Read-only rules from widget settings (page scope). */
  derived: AppRule[]
  ctx: PhraseCtx
  selected: string | null
  onSelect: (key: string) => void
  onChange: (rules: AppRule[]) => void
  onAdd: (trigger: RuleTrigger) => void
  canAdd: boolean
}) {
  const [query, setQuery] = useState("")
  const [category, setCategory] = useState<RuleCategory>("all")
  const groups = useMemo(() => groupRules(rules, ctx, { category, query }), [rules, ctx, category, query])
  const derivedShown = useMemo(() => groupRules(derived, ctx, { category, query }).flatMap((g) => g.rules), [derived, ctx, category, query])
  const counts = useMemo(() => Object.fromEntries(RULE_CATEGORIES.map((c) => [c.id, c.id === "all" ? rules.length : groupRules(rules, ctx, { category: c.id }).reduce((n, g) => n + g.rules.length, 0)])), [rules, ctx])
  const filtering = !!query.trim() || category !== "all"

  // Arrow keys / Home / End move between the rules' buttons.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return
    const t = e.target as HTMLElement
    if (!t.matches("[data-rule-item]")) return
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-rule-item]")]
    const i = items.indexOf(t)
    const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 : i + (e.key === "ArrowDown" ? 1 : -1)
    if (next < 0 || next >= items.length) return
    e.preventDefault()
    items[next].focus()
  }

  const duplicate = (r: AppRule) => {
    const id = newRuleId(rules.map((x) => x.id))
    onChange([...rules, { ...structuredClone(r), id, name: `${r.name || r.id} (copy)` }])
    onSelect(id)
  }

  return (
    <aside className="min-w-0 space-y-2" aria-label="Rules" data-rule-list>
      {(rules.length > 0 || derived.length > 0) && (
        <div className="space-y-1">
          <SearchInput size="sm" value={query} onValueChange={setQuery} placeholder="Search rules…" aria-label="Search rules" data-rule-search />
          <Select size="sm" aria-label="Show rules for" value={category} onChange={(e) => setCategory(e.target.value as RuleCategory)} data-rule-category
            options={RULE_CATEGORIES.map((c) => ({ value: c.id, label: `${c.label} (${counts[c.id] ?? 0})` }))} />
        </div>
      )}

      <div className="space-y-3" onKeyDown={onKeyDown}>
        {groups.map((g) => (
          <section key={g.key} aria-label={g.label} className="space-y-1" data-rule-group={g.category}>
            <h4 className="text-2xs font-semibold text-fg-muted">{g.label}</h4>
            <ul className="space-y-1">
              {g.rules.map((r) => {
                const at = rules.findIndex((x) => x.id === r.id)
                const same = rules.filter((x) => ruleGroupKey(x.when) === ruleGroupKey(r.when))
                const first = same[0]?.id === r.id
                const last = same[same.length - 1]?.id === r.id
                return (
                  <li key={r.id} className={cn("rounded-md border px-2 py-1.5", selected === r.id ? "border-primary bg-primary-wash" : "border-border hover:bg-subtle", !r.enabled && "opacity-70")}>
                    <button type="button" className="block w-full rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]" onClick={() => onSelect(r.id)}
                      aria-current={selected === r.id ? "true" : undefined} data-rule-item={r.id}>
                      <span className="flex items-center gap-1 text-xs font-medium text-fg"><span className="truncate">{r.name || r.id}</span>{!r.enabled && <Badge>Off</Badge>}</span>
                      <RuleSentence rule={r} ctx={ctx} hideWhen compact className="mt-0.5 text-2xs text-fg-muted" />
                    </button>
                    <div className="mt-0.5 flex gap-0.5">
                      <IconButton size="sm" label="Move up (runs earlier)" icon={<ArrowUp />} disabled={first || at < 0} onClick={() => onChange(moveWithinGroup(rules, r.id, -1))} />
                      <IconButton size="sm" label="Move down (runs later)" icon={<ArrowDown />} disabled={last || at < 0} onClick={() => onChange(moveWithinGroup(rules, r.id, 1))} />
                      <IconButton size="sm" label="Duplicate rule" icon={<Copy />} disabled={!canAdd} onClick={() => duplicate(r)} />
                      <IconButton size="sm" label="Delete rule" icon={<Trash2 />} onClick={() => onChange(rules.filter((x) => x.id !== r.id))} />
                    </div>
                  </li>
                )
              })}
            </ul>
          </section>
        ))}

        {derivedShown.length > 0 && (
          <section aria-label="Set up in widget settings" className="space-y-1" data-rule-group="derived">
            <h4 className="flex items-center gap-1 text-2xs font-semibold text-fg-muted"><Lock className="size-3" aria-hidden /> Set up in widget settings</h4>
            <ul className="space-y-1">
              {derivedShown.map((r) => (
                <li key={r.id} className={cn("rounded-md border border-dashed px-2 py-1.5", selected === `${DERIVED_KEY}${r.id}` ? "border-primary bg-primary-wash" : "border-border hover:bg-subtle")}>
                  <button type="button" className="block w-full rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--theme-primary)]" onClick={() => onSelect(`${DERIVED_KEY}${r.id}`)}
                    aria-current={selected === `${DERIVED_KEY}${r.id}` ? "true" : undefined} data-rule-item={`${DERIVED_KEY}${r.id}`}>
                    <span className="flex items-center gap-1 text-xs font-medium text-fg"><span className="truncate">{r.name || r.id}</span><Badge tone="warning">Read-only</Badge></span>
                    <RuleSentence rule={r} ctx={ctx} compact className="mt-0.5 text-2xs text-fg-muted" />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      {!rules.length && !derived.length && (
        <div className="space-y-2 rounded-md border border-dashed border-border p-3" data-rules-empty>
          <p className="text-xs text-fg">No rules yet.</p>
          <p className="text-2xs text-fg-muted">A rule makes the page react: <strong>When</strong> something happens, <strong>if</strong> conditions hold, <strong>then</strong> run actions in order. Start with one of these:</p>
          <div className="flex flex-col gap-1">
            {STARTERS.map((s) => <Button key={s.trigger} size="sm" variant="secondary" leadingIcon={<Plus />} className="justify-start" onClick={() => onAdd(s.trigger)} data-rule-starter={s.trigger}>{s.label}</Button>)}
          </div>
        </div>
      )}
      {filtering && !groups.length && !derivedShown.length && (rules.length > 0 || derived.length > 0) && (
        <div className="space-y-1 rounded-md border border-dashed border-border p-2 text-2xs text-fg-muted" role="status">
          <p>No rules match.</p>
          <Button size="sm" variant="ghost" onClick={() => { setQuery(""); setCategory("all") }}>Show all rules</Button>
        </div>
      )}

      {(rules.length > 0 || derived.length > 0) && (
        <Button size="sm" variant="secondary" leadingIcon={<Plus />} onClick={() => onAdd(defaultTriggerFor(category))} disabled={!canAdd} data-add-rule>
          {category === "buttons" ? "Add a button rule" : "Add rule"}
        </Button>
      )}
      {!canAdd && <p className="text-2xs text-fg-muted">At most 50 rules here.</p>}
    </aside>
  )
}

/** A rule a widget's own settings imply: shown as a sentence, with "Move into Rules" for a button's older steps. */
export function DerivedRuleView({ rule, ctx, onMove }: { rule: AppRule; ctx: PhraseCtx; /** Absent: it is changed in the widget's settings. */ onMove?: () => void }) {
  return (
    <div className="space-y-3" data-derived-rule={rule.id}>
      <div className="space-y-1.5 rounded-md border border-warning bg-warning-wash p-2 text-xs text-fg">
        <p className="font-semibold">{rule.name || rule.id} — set up in the widget’s settings</p>
        {onMove
          ? <p className="text-2xs">These steps are saved on the button itself (the older way). They work as shown. Move them into Rules to change them here: the button then runs this rule, and it works exactly the same.</p>
          : <p className="text-2xs">These steps come from the widget’s own settings (a row action or a reply box). Select the widget on the page to change them.</p>}
        {onMove && <Button size="sm" leadingIcon={<ArrowRightLeft />} onClick={onMove} data-derived-move>Move into Rules</Button>}
      </div>
      <RuleSentence rule={rule} ctx={ctx} />
    </div>
  )
}
