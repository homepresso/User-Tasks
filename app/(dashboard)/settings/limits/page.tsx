import { notFound } from 'next/navigation'
import { getSessionDbWithUser } from '@/lib/providers/db/session'
import { viewerCanSeeInfrastructure } from '@/lib/admin/infrastructure'
import { listLimitHistory, listLimitOverrides, listLimitViews } from '@/lib/limits/admin'
import { LimitsSettings } from '@/components/settings/limits-view'

/**
 * Settings → Limits: every operational limit (upload sizes, import rows and
 * cells, grid caps, workflow, agent and API limits …) with its effective
 * value, default and safe range; change it, reset it, or override it for one
 * workspace, without a redeploy (lib/limits). Instance admins only
 * (INSTANCE_ADMIN_EMAILS / instance.admin_emails, like Infrastructure) —
 * workspace roles don't grant it and everyone else gets a 404; every action
 * re-checks (app/actions/limits.ts).
 */
export const dynamic = 'force-dynamic'

export default async function LimitsPage() {
  const { user } = await getSessionDbWithUser()
  if (!(await viewerCanSeeInfrastructure(user))) notFound()
  const [limits, overrides, history] = await Promise.all([listLimitViews(), listLimitOverrides(), listLimitHistory({ limit: 50 })])
  return <LimitsSettings initial={{ limits, overrides, history }} vercel={Boolean(process.env.VERCEL)} />
}
