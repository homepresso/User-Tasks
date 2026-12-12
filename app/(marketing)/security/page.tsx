import { SecurityPage } from '@/components/site/security-page'
import { pageMetadata } from '@/lib/seo/site'
import { SECURITY_META } from '@/lib/site-copy'

export const metadata = pageMetadata({ path: SECURITY_META.path, title: SECURITY_META.title, description: SECURITY_META.description })

/** Security (site revamp, Phase 5). Copy: lib/site-copy; layout: components/site/security-page.tsx. */
export default function Page() {
  return <SecurityPage />
}
