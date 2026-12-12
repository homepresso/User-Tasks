import type { ReactNode } from 'react'
import type { Link as CopyLink } from '@/lib/site-copy'
import { Actions, Heading, Lead, Section } from './primitives'

/**
 * The closing call to action every marketing page ends with (before the
 * footer): a dark band with the splash glow, a heading, an optional intro and
 * the actions (primary amber, secondary outline, then text links).
 */
export function CtaBand({ heading, intro, actions, label = 'Get started', children }: { heading: ReactNode; intro?: ReactNode; actions: CopyLink[]; label?: string; children?: ReactNode }) {
  return (
    <div className="s-cta-band">
      <Section tone="dark" label={label}>
        <div className="s-close">
          <Heading size="h1">{heading}</Heading>
          {intro && <Lead>{intro}</Lead>}
          <Actions size="lg" links={actions} />
          {children}
        </div>
      </Section>
    </div>
  )
}
