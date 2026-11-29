'use client'

/**
 * The UserTasks trial where the Agent is set up and used
 * (lib/assistants/trial.ts; AssistantTrialView, never a key):
 *  - AssistantTrialNotice: Settings → Agent — "UserTasks trial — Claude
 *    Sonnet 5.5 · $7.42 of $10.00 left", the 80% warning and the
 *    credit-used message pointing to adding a provider on that page;
 *  - AssistantTrialLine: the Agent panel's one line (only at 80% used or
 *    when the credit is used). USD always.
 */
import Link from 'next/link'
import { InlineNotice } from '@/components/ui/inline-notice'
import type { AssistantTrialView } from '@/lib/assistants/types'

export const usd = (n: number) => `$${(Math.round((Number(n) || 0) * 100) / 100).toFixed(2)}`

/** "UserTasks trial — Claude Sonnet 5.5 · $7.42 of $10.00 left" / "· Credit used". */
export function trialLine(trial: AssistantTrialView): string {
  return `UserTasks trial — ${trial.label} · ${trial.exhausted ? 'Credit used' : `${usd(trial.remaining_usd)} of ${usd(trial.budget_usd)} left`}`
}

const docs = <Link href="/docs/agent-trial" className="underline underline-offset-2">About the trial</Link>

/** Settings → Agent: the trial as the Agent's ready-made provider (shown while no provider of the workspace's own is saved). */
export function AssistantTrialNotice({ trial, configured }: { trial: AssistantTrialView | undefined; configured: boolean }) {
  if (!trial || configured) return null
  if (!trial.eligible) {
    return <div data-testid="assistant-trial-notice"><InlineNotice tone="warning" message={<>The UserTasks trial isn&apos;t available for this workspace. Add your own provider below for the Agent to appear. {docs}</>} /></div>
  }
  const line = trialLine(trial)
  return (
    <div data-testid="assistant-trial-notice">
      {trial.exhausted
        ? <InlineNotice tone="danger" message={<><strong className="font-semibold">{line}.</strong> Add your own provider below to keep using the Agent. {docs}</>} />
        : trial.warning
          ? <InlineNotice tone="warning" message={<><strong className="font-semibold">{line}.</strong> {trial.message} {docs}</>} />
          : <InlineNotice tone="info" message={<><strong className="font-semibold">{line}.</strong> Ready: the Agent runs on the trial model until you save your own provider below (the credit left is kept). {docs}</>} />}
    </div>
  )
}

/** The Agent panel: a one-line notice at 80% used or when the credit is used (the link only for people who can change the settings). */
export function AssistantTrialLine({ trial, canManage }: { trial: AssistantTrialView | undefined | null; canManage: boolean }) {
  if (!trial?.in_use || !(trial.warning || trial.exhausted)) return null
  return (
    <p className={`rounded-md border px-2 py-1.5 text-2xs ${trial.exhausted ? 'border-danger' : 'border-warning'}`} data-testid="assistant-trial-line">
      {trialLine(trial)}.{' '}
      {canManage
        ? <Link href="/settings/assistants" className="underline underline-offset-2">Add your own provider</Link>
        : 'Ask an admin to add a model provider in Settings → Agent.'}
    </p>
  )
}
