import { EnterprisePage } from '@/components/site/enterprise-page'
import { pageMetadata } from '@/lib/seo/site'
import { ENTERPRISE_META } from '@/lib/site-copy'

export const metadata = pageMetadata({ path: ENTERPRISE_META.path, title: ENTERPRISE_META.title, description: ENTERPRISE_META.description })

/** Enterprise (site revamp, Phase 5). Copy: lib/site-copy; layout: components/site/enterprise-page.tsx. */
export default function Page() {
  return <EnterprisePage />
}
