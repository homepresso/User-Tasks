import type { Item } from '@/lib/site-copy'

type Zone = { label: string; items: Item[] }

/** A setting name such as GALLERY_INDEX_URL or FONTS_REMOTE=on is shown as code. */
const isSetting = (text: string) => /^[A-Z][A-Z0-9_]*(=\S+)?$/.test(text)

/**
 * A plain data-flow picture: what runs inside your environment, the line
 * around it, and the services outside that are reached only once an
 * administrator turns them on. Text boxes only, no icons; it reads top to
 * bottom as two labelled lists for screen readers.
 */
export function BoundaryDiagram({ inside, outside, never }: { inside: Zone; outside: Zone; never?: string }) {
  return (
    <figure className="s-boundary">
      <div className="s-boundary-inside">
        <p className="s-boundary-label">{inside.label}</p>
        <ul className="s-boundary-boxes" role="list" aria-label={inside.label}>
          {inside.items.map((item) => <li key={item.title} className="s-boundary-box"><strong>{item.title}</strong><span>{item.body}</span></li>)}
        </ul>
      </div>
      <div className="s-boundary-outside">
        <p className="s-boundary-label">{outside.label}</p>
        <ul className="s-boundary-boxes" role="list" aria-label={outside.label}>
          {outside.items.map((item) => <li key={item.title} className="s-boundary-box" data-off=""><strong>{item.title}</strong>{isSetting(item.body) ? <code>{item.body}</code> : <span>{item.body}</span>}</li>)}
        </ul>
      </div>
      {never && <figcaption className="s-caption">{never}</figcaption>}
    </figure>
  )
}
