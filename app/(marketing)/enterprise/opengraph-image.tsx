import { OG_CONTENT_TYPE, OG_SIZE, renderOgImage } from '@/lib/brand/og'

/** Link-preview card for this page (see lib/brand/og.tsx). */
export const alt = 'Run UserTasks at scale, on your terms'
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

export default function Image() {
  return renderOgImage({ eyebrow: 'Enterprise', title: 'Run UserTasks at scale, on your terms', subtitle: 'The open source platform, plus the extensions and support your deployment needs.' })
}
