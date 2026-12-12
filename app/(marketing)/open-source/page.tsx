import { OpenSourcePage } from '@/components/site/open-source-page'
import { pageMetadata } from '@/lib/seo/site'
import { OPEN_SOURCE_META } from '@/lib/site-copy'

export const metadata = pageMetadata({ path: OPEN_SOURCE_META.path, title: OPEN_SOURCE_META.title, description: OPEN_SOURCE_META.description })

/** Open source (site revamp, Phase 5). Copy: lib/site-copy; layout: components/site/open-source-page.tsx. */
export default function Page() {
  return <OpenSourcePage />
}
