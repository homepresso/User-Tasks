'use client'

/**
 * The agent trial in the UI (lib/agents/trial.ts, read 'agents.trial'):
 *  - AgentTrialNotice: the agent designer's line under the provider —
 *    "Using the UserTasks trial model (Claude Sonnet 5.5) · $7.42 of $10.00
 *    left", the 80% warning and the "credit used" message;
 *  - AgentTrialPanel: Agents → Costs & budgets, the credit and spend per day.
 * Shown only when the server offers the trial. USD always.
 */
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useQuery } from '@tanstack/react-query'
import { serverQuery } from '@/lib/server-read'
import { InlineNotice } from '@/components/ui/inline-notice'
import { Card, CardBody, CardHeader } from '@/components/ui/card'
import { StatCard, StatGrid } from '@/components/ui/stat-card'
import { Button } from '@/components/ui/button'
import type { CostSeries } from '@/lib/agents/cost-breakdown'

const CostOverTimeChart = dynamic(() => import('./cost-charts').then((m) => m.CostOverTimeChart), { ssr: false })

export interface AgentTrialData {
  enabled: boolean
  eligible: boolean
  model: string
  label: string
  budget_usd: number
  spent_usd: number
  remaining_usd: number
  used: number
  warning: boolean
  exhausted: boolean
  calls: number
  message: string | null
  default_provider: { id: string; name: string | null; type: string } | null
  in_use: boolean
  daily: Array<{ day: string; cost_usd: number; calls: number; tokens: number }>
}

export const usd = (n: number) => `$${(Math.round((Number(n) || 0) * 100) / 100).toFixed(2)}`

export function useAgentTrial() {
  return useQuery({
    queryKey: ['agent-trial'],
    queryFn: async () => (await serverQuery('agents.trial')) as unknown as AgentTrialData,
    staleTime: 30_000,
  })
}

/** The provider list's "no provider chosen" option. */
export function noProviderLabel(trial: AgentTrialData | undefined): string {
  if (trial?.default_provider) return `Workspace default (${trial.default_provider.name ?? trial.default_provider.type})`
  if (trial?.enabled && trial.eligible) return `UserTasks trial model (${trial.label})`
  return 'Select AI provider…'
}

/** "Using the UserTasks trial model (Claude Sonnet 5.5) · $7.42 of $10.00 left" for "no provider chosen" agents. */
export function AgentTrialNotice({ trial }: { trial: AgentTrialData | undefined }) {
  if (!trial?.in_use) return null
  const line = `Using the UserTasks trial model (${trial.label}) · ${usd(trial.remaining_usd)} of ${usd(trial.budget_usd)} left`
  const integrations = <Button asChild size="sm" variant="secondary"><Link href="/integrations">Add your own provider</Link></Button>
  return (
    <div data-testid="agent-trial-notice">
      {trial.exhausted ? <InlineNotice tone="danger" message={trial.message ?? line} actions={integrations} />
        : trial.warning ? <InlineNotice tone="warning" message={<><strong className="font-semibold">{line}.</strong> {trial.message}</>} actions={integrations} />
        : <InlineNotice tone="info" message={<>{line}. The model field applies once you add your own provider in Integrations.</>} />}
    </div>
  )
}

/** Agents → Costs & budgets: the trial credit and its spend per day. */
export function AgentTrialPanel() {
  const { data: trial } = useAgentTrial()
  if (!trial?.enabled || !trial.eligible) return null
  const series: CostSeries = {
    keys: trial.daily.length ? ['trial'] : [],
    labels: { trial: `Trial (${trial.label})` },
    points: trial.daily.map((d) => ({ day: d.day, trial: d.cost_usd })),
  }
  return (
    <Card padding="none" className="mb-4" data-testid="agent-trial-panel">
      <CardHeader title="Agent trial" description={trial.in_use
        ? `Agents without a provider run on the UserTasks trial model (${trial.label}) until the ${usd(trial.budget_usd)} credit is used.`
        : `This workspace uses its own provider (${trial.default_provider?.name ?? trial.default_provider?.type ?? 'chosen on each agent'}); the trial credit left stays available.`} />
      <CardBody className="space-y-3">
        {trial.message && <InlineNotice tone={trial.exhausted ? 'danger' : 'warning'} message={trial.message} />}
        <StatGrid>
          <StatCard label="Credit left" value={usd(trial.remaining_usd)} hint={`Of the ${usd(trial.budget_usd)} trial credit`} tone={trial.exhausted ? 'danger' : trial.warning ? 'warning' : undefined} />
          <StatCard label="Spent" value={usd(trial.spent_usd)} hint="Charged from each model call's reported tokens (input, output, cache reads and writes)" />
          <StatCard label="Model calls" value={trial.calls.toLocaleString('en-US')} />
        </StatGrid>
        <div className="h-2 w-full overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Trial credit used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(trial.used * 100)}>
          <div className={trial.exhausted ? 'h-full bg-danger' : trial.warning ? 'h-full bg-warning' : 'h-full bg-primary'} style={{ width: `${Math.min(100, Math.round(trial.used * 100))}%` }} />
        </div>
        <CostOverTimeChart series={series} currency="USD" title="Trial spend per day (last 30 days)" />
      </CardBody>
    </Card>
  )
}
