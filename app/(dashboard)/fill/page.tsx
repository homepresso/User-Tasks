import type { Metadata } from 'next'
import { FormsHub } from '@/components/forms/forms-hub'

export const metadata: Metadata = { title: 'Forms' }

/** Forms you can fill in or start, your drafts and your submissions (the phone tab bar's Forms tab; /fill/<id> fills one in). */
export default function FormsPage() {
  return <FormsHub />
}
