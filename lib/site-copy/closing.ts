import { CONTACT_HREF, CTA } from './shared'
import type { Link } from './types'

/**
 * The closing call to action (components/site/cta-band.tsx) for the pages
 * that had none. One pattern everywhere: the try or context action first,
 * then Talk to us. Headings follow the other pages' closes.
 */
export type PageClose = { heading: string; intro: string; primary: Link; secondary: Link }

const talk: Link = CTA.talkShort

export const PAGE_CLOSES = {
  tasks: {
    heading: 'Give every request an owner.',
    intro: 'Try the task list and approvals in the free online sandbox, or talk to us about running UserTasks inside your own network.',
    primary: CTA.try,
    secondary: talk,
  },
  dataReports: {
    heading: 'Report on the work you already do.',
    intro: 'Try data tables and saved reports in the free online sandbox, or talk to us about running UserTasks on your own infrastructure.',
    primary: CTA.try,
    secondary: talk,
  },
  install: {
    heading: 'Install it on your own servers.',
    intro: 'The install guide covers the one-line installer, Docker, Kubernetes and air-gapped networks, step by step.',
    primary: { label: 'Read the install guide', href: '/docs/self-hosting/install' },
    secondary: talk,
  },
  infopath: {
    heading: 'See your own form converted.',
    intro: 'Upload an InfoPath form template (.xsn) and preview the web form it becomes. Free, and no account needed.',
    primary: { label: 'Upload a form', href: '#try' },
    secondary: talk,
  },
  sharepoint: {
    heading: 'Plan your SharePoint migration with us.',
    intro: 'Tell us which farm versions, workflows and forms you need to move, and we will help you plan the migration.',
    primary: CTA.try,
    secondary: { label: 'Talk to us about migration', href: CONTACT_HREF },
  },
  extensions: {
    heading: 'Add what your deployment needs.',
    intro: 'Every extension runs on the open source core. Try the core online first, or talk to us about licences for your deployment.',
    primary: CTA.try,
    secondary: talk,
  },
  support: {
    heading: 'Get support from the team that builds it.',
    intro: 'Tell us how you run UserTasks and the cover you need, and we will suggest a plan.',
    primary: talk,
    secondary: CTA.try,
  },
  solutions: {
    heading: 'Evaluate it online. Run it on your own infrastructure.',
    intro: 'Start in the free sandbox, then deploy the same product inside your own network when you are ready.',
    primary: CTA.try,
    secondary: talk,
  },
  useCases: {
    heading: 'Build it on an engine you control.',
    intro: 'Open source under Apache-2.0. Try it online, or run it next to your own systems.',
    primary: CTA.try,
    secondary: talk,
  },
} as const satisfies Record<string, PageClose>
