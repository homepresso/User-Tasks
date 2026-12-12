'use client'

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'

export type TabItem = { title: string; panel: ReactNode }

/**
 * Accessible tabs (WAI-ARIA tabs pattern: arrow keys, Home and End). Every
 * panel is rendered on the server and hidden when inactive, so the content
 * is in the HTML for crawlers and for people without JavaScript.
 */
export function Tabs({ items, label }: { items: TabItem[]; label: string }) {
  const [active, setActive] = useState(0)
  const id = useId()
  const refs = useRef<Array<HTMLButtonElement | null>>([])
  /** Select a tab and scroll it fully into the (scrolling) tab row. */
  const select = (index: number) => { setActive(index); refs.current[index]?.scrollIntoView({ block: 'nearest', inline: 'nearest' }) }
  const focus = (index: number) => { const next = (index + items.length) % items.length; select(next); refs.current[next]?.focus() }
  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'ArrowRight') focus(active + 1)
    else if (event.key === 'ArrowLeft') focus(active - 1)
    else if (event.key === 'Home') focus(0)
    else if (event.key === 'End') focus(items.length - 1)
    else return
    event.preventDefault()
  }
  return (
    <div>
      <div className="s-tabs-list" role="tablist" aria-label={label} onKeyDown={onKey}>
        {items.map((item, index) => (
          <button key={item.title} ref={(el) => { refs.current[index] = el }} type="button" role="tab" id={`${id}-tab-${index}`} aria-controls={`${id}-panel-${index}`} aria-selected={index === active} tabIndex={index === active ? 0 : -1} className="s-tab" onClick={() => select(index)}>
            {item.title}
          </button>
        ))}
      </div>
      {items.map((item, index) => (
        <div key={item.title} role="tabpanel" id={`${id}-panel-${index}`} aria-labelledby={`${id}-tab-${index}`} hidden={index !== active} className="s-tab-panel" tabIndex={0}>
          {item.panel}
        </div>
      ))}
    </div>
  )
}
