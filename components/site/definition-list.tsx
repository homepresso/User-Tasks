import type { Item } from '@/lib/site-copy'

/**
 * Term and description pairs on hairlines: a bold term beside (or above, on
 * phones) a sentence or two. For dense factual lists, such as the security
 * controls, where a card grid would be too loose. No icons.
 */
export function DefinitionList({ items, columns = 1 }: { items: Item[]; columns?: 1 | 2 }) {
  return (
    <dl className="s-defs" data-cols={columns}>
      {items.map((item) => (
        <div key={item.title} className="s-def">
          <dt>{item.title}</dt>
          <dd>{item.body}</dd>
        </div>
      ))}
    </dl>
  )
}
