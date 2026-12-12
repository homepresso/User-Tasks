import type { CSSProperties } from 'react'
import Link from 'next/link'
import type { Item } from '@/lib/site-copy'
import { Heading } from './primitives'

/**
 * Hairline-separated cells: a title and a sentence each. No icons, no
 * "Learn more": when an item has a link, the whole cell is the link.
 */
export function FeatureGrid({ items, cols = 3, headingLevel = 3 }: { items: Item[]; cols?: 1 | 2 | 3 | 4; headingLevel?: 3 | 4 }) {
  return (
    <ul className="s-grid" data-cols={cols} role="list">
      {items.map((item) => {
        const body = <><Heading level={headingLevel}>{item.title}</Heading><p>{item.body}</p></>
        return (
          <li key={item.title} className="s-cell">
            {item.href ? <Link href={item.href} className="s-card-link s-stack" style={{ gap: 'var(--site-space-2)' }}>{body}</Link> : body}
          </li>
        )
      })}
    </ul>
  )
}

/** Deployment options on a rail (vertical on phones, horizontal from 960px). `emphasis` fills the first marker. */
export function OptionRail({ items, emphasisFirst = true, headingLevel = 3 }: { items: Item[]; emphasisFirst?: boolean; headingLevel?: 2 | 3 }) {
  return (
    <ol className="s-options" role="list" style={{ "--s-options-count": items.length } as CSSProperties}>
      {items.map((item, index) => (
        <li key={item.title} className="s-option" data-emphasis={emphasisFirst && index === 0 ? '' : undefined}>
          {item.href ? <Link href={item.href} className="s-card-link s-stack" style={{ gap: 'var(--site-space-2)' }}><Heading level={headingLevel} size="h4">{item.title}</Heading><p>{item.body}</p></Link> : <><Heading level={headingLevel} size="h4">{item.title}</Heading><p>{item.body}</p></>}
        </li>
      ))}
    </ol>
  )
}
