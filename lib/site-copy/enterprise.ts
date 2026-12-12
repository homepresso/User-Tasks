import { CTA } from './shared'
import type { Block, Faq, Item, Link, PageMeta } from './types'

/**
 * /enterprise: the community edition next to the paid extensions and
 * support, with "Talk to us". No published prices on this page (owner
 * decision); the extension pages keep their own facts.
 */

export const ENTERPRISE_META: PageMeta = {
  path: '/enterprise',
  title: 'UserTasks for enterprise: extensions, support and private deployment | UserTasks',
  description: 'Run UserTasks on your own infrastructure with paid extensions for SharePoint Server, infrastructure choice and remote processing, plus support from the team that builds it.',
}

export const ENTERPRISE_HERO = {
  heading: 'Run UserTasks at scale, on your terms.',
  intro: 'Start with the open source platform. Add extensions and support when your deployment needs them. Everything runs on your own infrastructure.',
  primary: CTA.talkShort,
  secondary: CTA.deploy,
}

export type EditionColumn = { name: string; summary: string; includes: string[]; cta: Link }

export const ENTERPRISE_EDITIONS: Block & { community: EditionColumn; enterprise: EditionColumn } = {
  heading: 'Community and enterprise',
  community: {
    name: 'Community edition',
    summary: 'The full open source platform, free under Apache-2.0.',
    includes: [
      'Forms, workflows, tasks and approvals, data tables and reports',
      'Integrations, connectors, the REST API, MCP server, SDK and CLI',
      'The agent, on any model you connect, including local models',
      'SAML, OIDC, LDAP and SCIM, roles and per-object permissions',
      'Audit trail and log export to your SIEM',
      'Docker, Kubernetes and air-gapped installs',
      'Help from the community on GitHub',
    ],
    cta: CTA.deploy,
  },
  enterprise: {
    name: 'Enterprise',
    summary: 'The community edition, plus the extensions and support you choose.',
    includes: [
      'Everything in the community edition',
      'Paid extensions: SharePoint, Infrastructure and Processing',
      'Support by email and phone from the team that builds UserTasks',
      'Consulting for implementation, process design and migrations',
      'Help planning private, on-premises and air-gapped deployments',
    ],
    cta: CTA.talkShort,
  },
}

export const ENTERPRISE_EXTENSIONS: Block & { items: Array<Item & { href: string }> } = {
  heading: 'Extensions',
  intro: 'Each extension is licensed separately and its licence is verified offline, so it works on isolated networks too.',
  items: [
    { title: 'SharePoint', body: 'Forms, workflows and migration tooling for SharePoint Server 2016, 2019 and Subscription Edition on premises.', href: '/sharepoint' },
    { title: 'Infrastructure', body: 'Guided moves of the database, sign-in, files, email, secrets and keys to the infrastructure you approve, with backup and rollback.', href: '/extensions/infrastructure' },
    { title: 'Processing', body: 'Remote workers on separate servers, to scale out and to keep processing in a particular network, region or country.', href: '/extensions/processing' },
  ],
}

export const ENTERPRISE_SUPPORT: Block & { items: Item[]; link: Link } = {
  heading: 'Support and services',
  items: [
    { title: 'Support plans', body: 'Write to the team that builds UserTasks about your installation, your apps or a problem you have hit, and talk it through by phone when that is quicker.' },
    { title: 'Consulting', body: 'Hands-on help with implementation, process design and migrations from other workflow tools.' },
    { title: 'Private deployment', body: 'Plan an on-premises, private cloud or air-gapped deployment with us.' },
  ],
  link: { label: 'See support plans', href: '/extensions/support' },
}

export const ENTERPRISE_CLOSE: Block & { primary: Link; secondary: Link } = {
  heading: 'Talk to us about your deployment.',
  intro: 'Tell us where UserTasks needs to run and what it has to connect to. We will help you plan it.',
  primary: CTA.talkShort,
  secondary: CTA.try,
}

export const ENTERPRISE_FAQS: Faq[] = [
  { question: 'Do we need an enterprise licence to use UserTasks in production?', answer: 'No. The community edition is free for any use under Apache-2.0. Extensions and support are optional.' },
  { question: 'Do extensions need an internet connection?', answer: 'No. Licences are verified offline against a key built into the app, so extensions work on air-gapped networks.' },
  { question: 'Can we use extensions in the online sandbox?', answer: 'No. Extensions are for self-hosted installs. The sandbox on usertasks.com is for evaluating the platform.' },
]
