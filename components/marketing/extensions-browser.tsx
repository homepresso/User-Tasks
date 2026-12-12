"use client"

import { useEffect, useMemo, useState, type ReactNode } from "react"
import { Search, X } from "lucide-react"

/**
 * The /extensions gallery filter: category chips and a search box over
 * cards rendered on the server (handed in by key, same order as `items`).
 * The first render is the full grid (static HTML for crawlers and no-JS);
 * ?category= and ?q= are read after hydration and kept in step with
 * replaceState, so a filtered view can be shared.
 */

export type BrowserItem = { key: string; category: string; text: string }

const chip = (active: boolean) => `inline-flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-(--site-radius-sm) border px-4 text-sm font-semibold outline-none transition-colors focus-visible:ring-2 focus-visible:ring-(color:--site-accent-ink) focus-visible:ring-offset-1 ${active
  ? "border-(color:--site-fg) bg-(color:--site-fg) text-(color:--site-bg)"
  : "border-(color:--site-line-strong) bg-(color:--site-bg) text-(color:--site-fg-body) hover:border-(color:--site-fg)"}`

export function ExtensionsBrowser({ items, cards, categories }: { items: BrowserItem[]; cards: ReactNode[]; categories: Array<{ id: string; label: string }> }) {
  const [category, setCategory] = useState("all")
  const [q, setQ] = useState("")
  const [ready, setReady] = useState(false)

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    const fromUrl = params.get("category")
    if (fromUrl && categories.some((c) => c.id === fromUrl)) setCategory(fromUrl)
    setQ(params.get("q") ?? "")
    setReady(true)
    // categories are fixed for the page
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (!ready) return
    const params = new URLSearchParams(window.location.search)
    if (category === "all") params.delete("category"); else params.set("category", category)
    if (q.trim()) params.set("q", q.trim()); else params.delete("q")
    const next = `${window.location.pathname}${params.size ? `?${params}` : ""}${window.location.hash}`
    if (next !== `${window.location.pathname}${window.location.search}${window.location.hash}`) window.history.replaceState(window.history.state, "", next)
  }, [category, q, ready])

  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const matchesQuery = (item: BrowserItem) => words.every((word) => item.text.includes(word))
  const visible = items.map((item, index) => ({ item, card: cards[index] })).filter(({ item }) => (category === "all" || item.category === category) && matchesQuery(item))
  const counts = useMemo(() => {
    const byQuery = items.filter((item) => words.every((word) => item.text.includes(word)))
    return Object.fromEntries([["all", byQuery.length], ...categories.map((c) => [c.id, byQuery.filter((item) => item.category === c.id).length])]) as Record<string, number>
  }, [items, categories, words.join(" ")]) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
        <div role="group" aria-label="Category" className="-mx-(--site-gutter) flex gap-2 overflow-x-auto px-(--site-gutter) pb-1 sm:mx-0 sm:flex-wrap sm:px-0" data-testid="extension-categories">
          {[{ id: "all", label: "Everything" }, ...categories].map((c) => (
            <button key={c.id} type="button" aria-pressed={category === c.id} onClick={() => setCategory(c.id)} className={chip(category === c.id)} data-testid={`extension-category-${c.id}`}>
              {c.label} <span className={`text-xs ${category === c.id ? "text-(color:--site-accent)" : "text-(color:--site-fg-muted)"}`}>{counts[c.id] ?? 0}</span>
            </button>
          ))}
        </div>
        <form role="search" className="w-full lg:max-w-xs" onSubmit={(e) => e.preventDefault()}>
          <label htmlFor="extensions-search" className="sr-only">Search extensions</label>
          <div className="relative">
            <Search size={17} aria-hidden="true" className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-(color:--site-fg-muted)" />
            <input
              id="extensions-search"
              type="search"
              autoComplete="off"
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Search: SharePoint, support…"
              className="s-input [&::-webkit-search-cancel-button]:hidden"
              style={{ paddingLeft: "2.5rem", paddingRight: "2.5rem" }}
              data-testid="extensions-search"
            />
            {q && <button type="button" onClick={() => setQ("")} aria-label="Clear search" className="absolute right-2 top-1/2 inline-flex size-7 -translate-y-1/2 items-center justify-center rounded-(--site-radius-sm) text-(color:--site-fg-muted) outline-none hover:bg-(color:--site-bg-muted) focus-visible:ring-2 focus-visible:ring-(color:--site-accent-ink)"><X size={15} aria-hidden="true" /></button>}
          </div>
        </form>
      </div>
      <p className="s-sr-only" aria-live="polite">{visible.length} {visible.length === 1 ? "item" : "items"} shown</p>
      {visible.length ? (
        <ul className="m-0 mt-8 grid list-none gap-5 p-0 sm:grid-cols-2 lg:grid-cols-3" data-testid="extension-grid">
          {visible.map(({ item, card }) => <li key={item.key} id={`extension-${item.key}`} className="scroll-mt-24">{card}</li>)}
        </ul>
      ) : (
        <div className="mt-8 rounded-(--site-radius-lg) border border-dashed border-(color:--site-line-strong) p-10 text-center text-sm text-(color:--site-fg-body)">
          Nothing matches that. <button type="button" onClick={() => { setQ(""); setCategory("all") }} className="font-semibold text-(color:--site-link) hover:underline">Show everything</button>
        </div>
      )}
    </div>
  )
}
