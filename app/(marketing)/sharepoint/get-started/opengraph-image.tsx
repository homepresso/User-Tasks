import { OG_CONTENT_TYPE, OG_SIZE, renderOgImage } from '@/lib/brand/og'
import { SHAREPOINT_GET_STARTED } from '@/lib/seo/sharepoint-facts'

/** Link-preview card for this page (see lib/brand/og.tsx). */
export const alt = SHAREPOINT_GET_STARTED.title
export const size = OG_SIZE
export const contentType = OG_CONTENT_TYPE

export default function Image() {
  return renderOgImage({ eyebrow: 'SharePoint Server', title: 'Get started with UserTasks for SharePoint Server', subtitle: 'Start the trial, install UserTasks, connect SharePoint and put a form on a list.' })
}
