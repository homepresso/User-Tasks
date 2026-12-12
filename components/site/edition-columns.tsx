import type { EditionColumn } from '@/lib/site-copy'
import { Button, Heading } from './primitives'

/**
 * Two (or three) editions side by side: a name, one line, what is included
 * and one call to action each. `emphasis` outlines one column in the accent;
 * no badges, no prices.
 */
export function EditionColumns({ columns, emphasis }: { columns: EditionColumn[]; emphasis?: string }) {
  return (
    <ul className="s-editions" role="list" data-count={columns.length}>
      {columns.map((column, index) => (
        <li key={column.name} className="s-edition" data-emphasis={column.name === emphasis ? '' : undefined}>
          <Heading level={3}>{column.name}</Heading>
          <p className="s-edition-summary">{column.summary}</p>
          <ul className="s-points">{column.includes.map((line) => <li key={line}>{line}</li>)}</ul>
          <Button href={column.cta.href} variant={column.name === emphasis || (!emphasis && index === 0) ? 'primary' : 'secondary'}>{column.cta.label}</Button>
        </li>
      ))}
    </ul>
  )
}
