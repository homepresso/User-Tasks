import { REPOSITORY_URL } from '@/lib/site-links'
import type { Link } from './types'

/**
 * Copy every public page shares: the calls to action, the facts line, the
 * navigation and the footer. Two paths everywhere: try it online, or deploy
 * it yourself. The hosted site is an evaluation sandbox, never a product tier.
 */

/** Where the hosted sandbox sign-up lives (Phase 4 creates /try and 301s /start to it). */
export const TRY_HREF = '/try'
/** Install guide: the one-line installer, Docker, Kubernetes and air-gapped. */
export const DEPLOY_HREF = '/install'
export const CONTACT_HREF = '/contact'

export const CTA = {
  try: { label: 'Try it online', href: TRY_HREF },
  deploy: { label: 'Deploy it yourself', href: DEPLOY_HREF },
  talk: { label: 'Talk to us about private deployment', href: CONTACT_HREF },
  talkShort: { label: 'Talk to us', href: CONTACT_HREF },
  signIn: { label: 'Sign in', href: '/login' },
} as const satisfies Record<string, Link>

/**
 * One plain line of facts under the hero calls to action. Rendered as text
 * separated by middle dots, never as pills.
 * "Runs without internet": self-hosted installs default the gallery index and
 * remote fonts to off, so nothing calls out until an admin configures it.
 */
export const FACTS_LINE = ['Apache-2.0', 'Runs without internet', 'Docker and Kubernetes'] as const

/** Top navigation shared strings (the menus themselves: nav.ts). */
export const NAV = {
  /** Components use repositoryUrl() so a fork's override applies; this is the default. */
  github: { label: 'GitHub', href: REPOSITORY_URL },
  /** The first thing a keyboard reaches: jumps past the navigation to <main id="main">. */
  skip: 'Skip to content',
} as const

/** The Platform menu: the product pages that exist today. */
export const PLATFORM_MENU: Array<Link & { description: string }> = [
  { label: 'Forms', href: '/forms', description: 'Grid designer, lookups, rules and file uploads' },
  { label: 'Workflows', href: '/workflows', description: 'Branches, parallel paths, timers and error paths' },
  { label: 'Tasks and approvals', href: '/tasks-and-approvals', description: 'One task list, team queues and escalation' },
  { label: 'Data and reports', href: '/data-and-reports', description: 'Data tables, saved reports and OData' },
  { label: 'Integrations and API', href: '/connectors', description: 'Connectors, any REST API, MCP and the CLI' },
  { label: 'Agents', href: '/ai-assistants', description: 'Build apps and work tasks on the model you choose' },
  { label: 'Documents', href: '/documents', description: 'Read, compare, convert and redact files' },
  { label: 'Images, audio and video', href: '/media', description: 'Transcribe, analyse and redact media' },
  { label: 'Extensions', href: '/extensions', description: 'Paid add-ons: SharePoint, Infrastructure, Processing' },
]

/** Group headings in the nav menus, the phone menu and the footer. */
export const MENU_GROUPS = { platform: 'Platform', migrate: 'Migrate', run: 'Run it', resources: 'Resources', company: 'Company' } as const

/** The Platform menu's second group and the footer's Migrate column: the migration pages. */
export const MIGRATE_MENU: Array<Link & { description: string }> = [
  { label: 'SharePoint Server', href: '/sharepoint', description: 'Replace SharePoint workflows and InfoPath forms on premises' },
  { label: 'InfoPath forms', href: '/infopath', description: 'Upload an .xsn and preview the converted form' },
  { label: 'SharePoint workflow migration', href: '/sharepoint-workflow-migration', description: 'Move 2010, 2013 and SharePoint Designer workflows' },
  { label: 'Nintex alternative', href: '/nintex-alternative', description: 'Import Nintex workflows and keep SharePoint for content' },
]

/** The nav's Run it menu and the footer's Run it column. */
export const RUN_IT_MENU: Array<Link & { description: string }> = [
  { label: 'Deployment', href: '/deployment', description: 'Air-gapped, on your own servers or in your own cloud' },
  { label: 'Security', href: '/security', description: 'No telemetry, single sign-on, audit trail, AI off by default' },
  { label: 'Install', href: '/install', description: 'One-line installer, Docker, Kubernetes or air-gapped' },
  { label: 'Open source', href: '/open-source', description: 'Apache-2.0: what is free and what the paid extensions add' },
  { label: 'Enterprise', href: '/enterprise', description: 'Paid extensions and support from the team that builds it' },
]

/** The nav's Resources menu and the footer's Resources column. */
export const RESOURCES_MENU: Array<Link & { description: string }> = [
  { label: 'Docs', href: '/docs', description: 'Guides for builders, admins and developers' },
  { label: 'Use cases', href: '/use-cases', description: 'Apps teams build on UserTasks' },
  { label: 'Gallery', href: '/gallery', description: 'Ready-made apps to install and adapt' },
  { label: 'API', href: '/docs/api', description: 'The REST API reference and OpenAPI spec' },
  { label: 'CLI', href: '/docs/cli', description: 'Work with UserTasks from the command line' },
  { label: 'Contact', href: CONTACT_HREF, description: 'Questions about private deployment or support' },
]

export const FOOTER = {
  tagline: 'The open source platform for business apps you run on your own infrastructure: on-premises, in your cloud or fully offline.',
  closing: { heading: 'Evaluate it online. Run it on your own infrastructure.', body: 'Start in the free sandbox, then deploy the same product inside your own network when you are ready.' },
  legal: 'UserTasks · Apache-2.0',
  support: { label: 'Support', href: '/extensions/support' },
  sitemap: 'Sitemap',
  contact: 'Contact',
} as const

/** Site-wide metadata (app/layout.tsx and the default Open Graph image). */
export const SITE_META = {
  title: 'UserTasks: open source business apps you can run anywhere, even offline',
  description: 'UserTasks is an open source (Apache-2.0) platform for forms, workflows, approvals and AI-assisted business apps. Self-host it on-premises, in your own cloud or fully air-gapped.',
  ogAlt: 'UserTasks: the open source workflow platform you can run fully offline.',
} as const
