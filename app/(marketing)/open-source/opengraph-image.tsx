import { OG_CONTENT_TYPE, OG_SIZE, renderOgImage } from '@/lib/brand/og'

/** Link-preview card for this page (see lib/brand/og.tsx). */
export const alt = 'Open source, all the way down'
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

export default function Image() {
  return renderOgImage({ eyebrow: 'Open source', title: 'Open source, all the way down', subtitle: 'Apache-2.0: read the code, audit it, run it on your own infrastructure and change it.' })
}
