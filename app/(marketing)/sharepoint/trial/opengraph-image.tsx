import { OG_CONTENT_TYPE, OG_SIZE, renderOgImage } from '@/lib/brand/og'
import { SHAREPOINT_TRIAL } from '@/lib/seo/sharepoint-facts'

/** Link-preview card for this page (see lib/brand/og.tsx). */
export const alt = SHAREPOINT_TRIAL.title
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

export default function Image() {
  return renderOgImage({ eyebrow: 'SharePoint Server', title: 'Try UserTasks for SharePoint Server free for 30 days', subtitle: 'Forms, workflows and migration tooling for SharePoint Server on premises.' })
}
