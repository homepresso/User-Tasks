import type { Link as CopyLink } from '@/lib/site-copy'
import { Heading, TextLink } from './primitives'

export type Row = { id?: string; title: string; context?: string; body: string; points?: string[]; links: CopyLink[] }

/**
 * Full-width rows (title · what changed and what UserTasks does · links), for
 * scannable lists that should not look like another card grid: the homepage's
 * "replace what is retired" section, and the options on /deployment
 * (`points` lists how each works; `id` makes the row an anchor).
 */
export function RowList({ rows }: { rows: Row[] }) {
  return (
    <ul className="s-rows" role="list">
      {rows.map((row) => (
        <li key={row.title} id={row.id} className="s-row">
          <Heading level={3}>{row.title}</Heading>
          <div>
            {row.context && <p className="s-row-context">{row.context}</p>}
            <p className="s-row-body">{row.body}</p>
            {row.points && row.points.length > 0 && <ul className="s-points s-row-points">{row.points.map((point) => <li key={point}>{point}</li>)}</ul>}
          </div>
          <ul className="s-row-links" role="list">
            {row.links.map((link) => <li key={link.href}><TextLink href={link.href}>{link.label} <span aria-hidden="true">→</span></TextLink></li>)}
          </ul>
        </li>
      ))}
    </ul>
  )
}
