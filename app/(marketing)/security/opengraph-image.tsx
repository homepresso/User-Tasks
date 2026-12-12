import { OG_CONTENT_TYPE, OG_SIZE, renderOgImage } from '@/lib/brand/og'

/** Link-preview card for this page (see lib/brand/og.tsx). */
export const alt = 'Security that stays inside your walls'
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

export default function Image() {
  return renderOgImage({ eyebrow: 'Security', title: 'Security that stays inside your walls', subtitle: 'Self-hosted, no telemetry, your identity provider, AI off by default and signed releases.' })
}
