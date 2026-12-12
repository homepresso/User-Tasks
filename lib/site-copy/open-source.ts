import { REPOSITORY_URL } from '@/lib/site-links'
import { CTA } from './shared'
import type { Block, Faq, Item, Link, PageMeta } from './types'

/**
 * /open-source: the licence, what is free and what is paid, and how to
 * contribute. Paid extensions are named with one
 * line each and nothing more (their code is never in the public repository).
 */

export const OPEN_SOURCE_META: PageMeta = {
  path: '/open-source',
  title: 'Open source under Apache-2.0: read it, run it, change it | UserTasks',
  description: 'UserTasks is open source under Apache-2.0: forms, workflows, tasks, data, reports, agents, the API and the CLI. See what is free, what the paid extensions add, and how to contribute.',
}

export const OPEN_SOURCE_HERO = {
  heading: 'Open source, all the way down.',
  intro: 'The UserTasks platform is licensed under Apache-2.0. Read the code, audit it, run it on your own infrastructure and change it to fit. If you ever stop using it, your apps and data stay with you.',
  primary: { label: 'View the source on GitHub', href: REPOSITORY_URL } as Link,
  secondary: CTA.deploy,
}

export const OPEN_SOURCE_LICENCE: Block & { points: string[]; link: Link } = {
  heading: 'What Apache-2.0 means for you',
  intro: 'Apache-2.0 is a permissive licence used by many infrastructure projects. In practice:',
  points: [
    'Use UserTasks for any purpose, commercial or not, at no cost.',
    'Run it on as many servers, for as many people, as you need.',
    'Change the code and keep your changes private, or share them.',
    'Redistribute it, with the licence and notices included.',
    'You get an explicit patent licence from contributors.',
  ],
  link: { label: 'Read the licence', href: `${REPOSITORY_URL}/blob/main/LICENSE` },
}

/** Running from source: the same commands as README.md (npm run setup:local writes .env.local and starts the local Supabase). */
export const OPEN_SOURCE_RUN: Block & { snippet: string; note: string; links: Link[] } = {
  heading: 'Run it from source',
  intro: 'Clone the repository and start a local copy with Git, Node.js and Docker. The first run prints a setup code you use to create your admin account in the browser.',
  snippet: `git clone ${REPOSITORY_URL}.git usertasks\ncd usertasks\nnpm run setup:local\nnpm run dev`,
  note: 'For a server your team will use, install a signed release instead of running from source.',
  links: [
    { label: 'Step-by-step guide for your computer', href: '/docs/self-hosting/quick-start' },
    { label: 'Install a release', href: '/install' },
  ],
}

/** Governance: mirrors GOVERNANCE.md (owner-confirmed Dec 10 2026: maintained by the UserTasks team). */
export const OPEN_SOURCE_GOVERNANCE: Block & { points: Item[]; links: Link[] } = {
  heading: 'How the project is run',
  intro: 'UserTasks is maintained by the UserTasks team, the people who build it, and the work happens in the open.',
  points: [
    { title: 'Maintainers', body: 'The UserTasks team reviews and merges pull requests, decides what goes into each release, signs releases and handles security reports.' },
    { title: 'Decisions in public', body: 'Work is proposed and discussed in GitHub issues and pull requests. Maintainers make the final call on design and scope, and say why when they turn a proposal down.' },
    { title: 'Every change is reviewed', body: 'All changes, including the maintainers\' own, go through a pull request that a maintainer reviews. Type checks, tests and a production build must pass before it is merged.' },
    { title: 'Safe upgrades', body: 'Database changes are additive, so upgrading never removes data. Releases are tagged with release notes, and release images are signed.' },
    { title: 'Complete on its own', body: 'The Apache-2.0 platform does not depend on paid extensions. Extensions and support are sold separately and live outside the public repository.' },
  ],
  links: [
    { label: 'Read the governance document', href: `${REPOSITORY_URL}/blob/main/GOVERNANCE.md` },
  ],
}

export const OPEN_SOURCE_FREE_VS_PAID: Block & { free: Item; paid: Array<Item & { href: string }>; support: Item & { href: string } } = {
  heading: 'What is free, and what is paid',
  intro: 'Everything you need to build and run business apps is in the open source platform. Paid extensions add specialist capabilities for self-hosted installs.',
  free: {
    title: 'Open source platform (free)',
    body: 'Forms, workflows, tasks and approvals, data tables, reports, integrations and connectors, the agent, the REST API, MCP server, SDK and CLI, config as code, SAML, OIDC, LDAP and SCIM, the audit trail, log export, every database, storage, email and key management provider, Docker, Kubernetes and air-gapped installs.',
  },
  paid: [
    { title: 'SharePoint', body: 'Forms, workflows and migration tooling for SharePoint Server on premises.', href: '/sharepoint' },
    { title: 'Infrastructure', body: 'Guided moves of each service to the infrastructure you choose, with backup and rollback.', href: '/extensions/infrastructure' },
    { title: 'Processing', body: 'Remote workers on separate servers, for scale and for processing in a particular network, region or country.', href: '/extensions/processing' },
  ],
  support: { title: 'Support and consulting', body: 'Help from the team that builds UserTasks, by email and phone, and hands-on consulting.', href: '/extensions/support' },
}

export const OPEN_SOURCE_CONTRIBUTE: Block & { steps: Item[]; links: Link[] } = {
  heading: 'Contribute',
  intro: 'Bug reports, fixes, connectors, form controls and gallery apps are all welcome.',
  steps: [
    { title: 'Open an issue', body: 'Describe the problem or the idea first, so we can agree on the approach.' },
    { title: 'Send a pull request', body: 'Branch from main and keep each pull request to one change, with tests where it touches the engine, validation, permissions or the API.' },
    { title: 'Pass the checks', body: 'Type checks, tests and a production build run on every pull request.' },
  ],
  links: [
    { label: 'Contributing guide', href: `${REPOSITORY_URL}/blob/main/CONTRIBUTING.md` },
    { label: 'Code of conduct', href: `${REPOSITORY_URL}/blob/main/CODE_OF_CONDUCT.md` },
    { label: 'Build an extension', href: '/docs/developers/extensions' },
  ],
}

export const OPEN_SOURCE_FAQS: Faq[] = [
  { question: 'Is the open source version limited?', answer: 'No. It is the full platform, with no user limits, no time limits and no licence key. Paid extensions add specific capabilities on top; the platform does not depend on them.' },
  { question: 'Can we run UserTasks commercially without paying?', answer: 'Yes. Apache-2.0 allows commercial use. Paid extensions and support are optional.' },
  { question: 'Is the code of the paid extensions open source?', answer: 'No. Paid extensions are licensed separately and are not part of the public repository.' },
]
