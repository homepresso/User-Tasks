'use client'

/**
 * The UserTasks trial in Agents → Costs & budgets (lib/agents/trial.ts, read
 * 'agents.trial'): the built-in Agent's trial credit and its spend per day.
 * (Settings → Agent shows the same credit where the Agent is set up:
 * components/settings/assistant-trial.tsx.) Shown only when the server
 * offers the trial. USD always.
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
      <CardHeader title="UserTasks trial (the Agent)" description={trial.in_use
        ? `The built-in Agent runs on the UserTasks trial model (${trial.label}) until the ${usd(trial.budget_usd)} credit is used.`
        : 'The built-in Agent uses this workspace\'s own provider (Settings → Agent); the trial credit left stays available.'}
        actions={<Button asChild size="sm" variant="secondary"><Link href="/settings/assistants">Agent settings</Link></Button>} />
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
