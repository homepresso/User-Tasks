import { DeploymentPage } from '@/components/site/deployment-page'
import { pageMetadata } from '@/lib/seo/site'
import { DEPLOYMENT_META } from '@/lib/site-copy'

export const metadata = pageMetadata({ path: DEPLOYMENT_META.path, title: DEPLOYMENT_META.title, description: DEPLOYMENT_META.description })

/** Deployment (site revamp, Phase 5). Copy: lib/site-copy; layout: components/site/deployment-page.tsx. */
export default function Page() {
  return <DeploymentPage />
}
