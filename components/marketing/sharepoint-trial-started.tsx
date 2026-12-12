'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Check, Copy, Download } from 'lucide-react'
import { DocLinks, MarketingFooter, MarketingHeader } from '@/components/marketing/marketing-ui'
import { Heading, Section, Stack, Text } from '@/components/site/primitives'
import { Hero } from '@/components/site/hero'
import { TRIAL_RESULT_KEY } from '@/components/marketing/sharepoint-trial-form'

interface TrialResult {
  licence: Record<string, unknown>
  licence_id: string
  farm_id: string
  expires_at: string
  existing: boolean
  message: string
  email: string
}

const STEPS = [
  { title: 'Sign in to UserTasks as an instance admin', body: 'Self-hosted UserTasks next to your farm. No UserTasks yet? Install it with one command (Docker), then come back.' },
  { title: 'Install the licence', body: 'Settings → Licence → upload the .licence file, or paste the licence. (If you started from inside UserTasks, it is already installed.)' },
  { title: 'Turn on SharePoint', body: 'Settings → Extensions → SharePoint → Enabled, then connect a site of the farm you named.' },
  { title: 'Install the add-in and build', body: 'Download the add-in package and its PowerShell script from UserTasks, add it to your App Catalog, and click UserTasks on any list.' },
]

/** /sharepoint/trial/started: the licence (from this tab) and what to do next. */
export function SharePointTrialStarted() {
  const [result, setResult] = useState<TrialResult | null>(null)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    try {
      const raw = sessionStorage.getItem(TRIAL_RESULT_KEY)
      if (raw) setResult(JSON.parse(raw) as TrialResult)
    } catch { /* private mode */ }
  }, [])
  const text = result ? `${JSON.stringify(result.licence, null, 2)}\n` : ''
  const ends = result ? new Date(result.expires_at).toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' }) : ''

  function download() {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `usertasks-sharepoint-trial-${result!.farm_id.slice(0, 8)}.licence`
    a.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="site">
      <MarketingHeader />
      <main id="main">
        <Hero
          crumbs={[{ label: 'SharePoint on-premises', href: '/sharepoint' }, { label: 'Free trial', href: '/sharepoint/trial' }, 'Trial ready']}
          heading="Your SharePoint trial has started."
          intro={result
            ? <span data-testid="trial-started-message">{result.message} It runs until <strong className="text-(color:--site-dark-fg)">{ends}</strong> on farm <code className="font-mono text-sm">{result.farm_id}</code>.</span>
            : <>We&apos;ve emailed your licence. Open the email and follow the steps below.</>}
          facts={['Trial ready']}
        />

        <Section label="Next steps">
          <div className="grid max-w-3xl gap-12">
            {result && (
              <div className="rounded-(--site-radius-lg) border border-(color:--site-line) bg-(color:--site-bg) p-5 shadow-(--site-shadow-frame)">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p className="m-0 text-sm font-semibold text-(color:--site-fg)">Licence <code className="font-mono text-xs">{result.licence_id}</code></p>
                  <div className="flex gap-2">
                    <button type="button" onClick={download} className="s-button" data-variant="secondary"><Download size={14} aria-hidden="true" /> Download .licence</button>
                    <button type="button" onClick={() => navigator.clipboard?.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }).catch(() => undefined)} className="s-button" data-variant="secondary">{copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />} {copied ? 'Copied' : 'Copy'}</button>
                  </div>
                </div>
                <pre tabIndex={0} className="mt-3 max-h-56 overflow-auto rounded-(--site-radius) bg-(color:--site-bg-muted) p-3 text-xs leading-5 text-(color:--site-fg-body)">{text}</pre>
              </div>
            )}
            <div>
              <Stack>
                <Heading size="h3">Next steps</Heading>
                <Text small>The full walkthrough, with every command: <Link href="/sharepoint/get-started" className="s-link">Get started in 4 steps</Link>.</Text>
              </Stack>
              <ol className="m-0 mt-6 grid list-none gap-5 p-0">
                {STEPS.map((step, i) => (
                  <li key={step.title} className="flex gap-4">
                    <span className="s-card-icon shrink-0 font-semibold" aria-hidden="true">{i + 1}</span>
                    <div><p className="m-0 font-semibold text-(color:--site-fg)">{step.title}</p><p className="s-small">{step.body}</p></div>
                  </li>
                ))}
              </ol>
            </div>
            <p className="s-panel-note">When the trial ends, the extension stops 24 hours later. Lists go back to SharePoint&apos;s own forms and SharePoint-triggered workflows pause; nothing is deleted. A licence ($7,500 USD per farm per year) brings everything back.</p>
            <DocLinks links={[
              { href: '/docs/sharepoint/trial', label: 'Trial guide' },
              { href: '/install', label: 'Install UserTasks' },
              { href: '/docs/sharepoint', label: 'SharePoint docs' },
              { href: '/contact', label: 'Buy or ask a question' },
            ]} />
          </div>
        </Section>
      </main>
      <MarketingFooter />
    </div>
  )
}
