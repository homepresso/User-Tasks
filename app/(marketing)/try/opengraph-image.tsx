import { OG_CONTENT_TYPE, OG_SIZE, renderOgImage } from '@/lib/brand/og'
import { TRY_HERO } from '@/lib/site-copy/try'

/** Link-preview card for this page (see lib/brand/og.tsx). */
export const alt = TRY_HERO.heading
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

export default function Image() {
  return renderOgImage({ eyebrow: 'Try it online', title: 'Try UserTasks in a free online sandbox', subtitle: 'Evaluate the full product online, then run it on your own infrastructure.' })
}
