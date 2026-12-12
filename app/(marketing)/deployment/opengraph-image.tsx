import { OG_CONTENT_TYPE, OG_SIZE, renderOgImage } from '@/lib/brand/og'

/** Link-preview card for this page (see lib/brand/og.tsx). */
export const alt = 'Deploy UserTasks where your data has to stay'
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

export default function Image() {
  return renderOgImage({ eyebrow: 'Deployment', title: 'Deploy UserTasks where your data has to stay', subtitle: 'Air-gapped, on-premises, Kubernetes, private cloud or multi-cloud. The same product in every environment.' })
}
