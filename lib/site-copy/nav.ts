import { MIGRATE_MENU, PLATFORM_MENU, RESOURCES_MENU, RUN_IT_MENU } from './shared'
import type { Link } from './types'

/**
 * The top bar's mega menus (components/site/nav.tsx). The links come from the
 * shared menu lists, so the nav, the phone menu and the footer never drift;
 * this module adds what only the mega menus show: the illustrated Platform
 * tiles' one-line outcomes, each menu's feature card and the button labels.
 * No badges, no announcement bar.
 */

/** The six illustrated Platform tiles, in order. `art` picks the drawing. */
export const NAV_ART_KINDS = ['workflows', 'forms', 'tasks', 'agents', 'data', 'integrations'] as const
export type NavArtKind = (typeof NAV_ART_KINDS)[number]

const TILE_LINES: Array<{ href: string; art: NavArtKind; outcome: string }> = [
  { href: '/workflows', art: 'workflows', outcome: 'Processes you can actually see' },
  { href: '/forms', art: 'forms', outcome: 'Forms that do the typing for you' },
  { href: '/tasks-and-approvals', art: 'tasks', outcome: 'Approvals that chase themselves' },
  { href: '/ai-assistants', art: 'agents', outcome: 'An agent that asks before it acts' },
  { href: '/data-and-reports', art: 'data', outcome: 'Numbers without the export' },
  { href: '/connectors', art: 'integrations', outcome: 'Systems that finally talk' },
]

function fromMenu(href: string) {
  const item = PLATFORM_MENU.find((entry) => entry.href === href)
  if (!item) throw new Error(`nav: ${href} is not in PLATFORM_MENU`)
  return item
}

export type NavTile = Link & { description: string; outcome: string; art: NavArtKind }
/** A menu's dark feature card. `steps` are the checked rows drawn behind the text. */
export type NavFeature = { eyebrow: string; title: string; description: string; action: string; href: string; steps: string[] }

export const NAV_PLATFORM = {
  tiles: TILE_LINES.map(({ href, art, outcome }) => ({ ...fromMenu(href), art, outcome })) as NavTile[],
  /** The rest of the Platform pages, as a row of icon links under the tiles. */
  more: PLATFORM_MENU.filter((item) => !TILE_LINES.some((tile) => tile.href === item.href)),
  feature: {
    eyebrow: 'Interactive demo',
    title: 'Watch the agent build an app',
    description: 'Ask the agent, shape the form and the workflow, then deploy it.',
    action: 'Play it',
    href: '/#demo-build',
    steps: ['Data table', 'Form', 'Form', 'Workflow', 'Report'],
  } satisfies NavFeature,
}

export const NAV_MIGRATE = {
  links: MIGRATE_MENU,
  feature: {
    eyebrow: 'Try it now',
    title: 'Preview a converted InfoPath form',
    description: 'Upload an .xsn file and see the form it becomes. Free, and no account needed.',
    action: 'Upload a form',
    href: '/infopath',
    steps: ['Upload the .xsn', 'Views', 'Repeating tables', 'Rules and validation', 'Web form'],
  } satisfies NavFeature,
}

export const NAV_RUN = {
  links: RUN_IT_MENU,
  feature: {
    eyebrow: 'Private deployment',
    title: 'Run it inside your own network',
    description: 'Talk to the team that builds UserTasks about air-gapped and on-premises installs.',
    action: 'Talk to us',
    href: '/contact',
    steps: ['Air-gapped bundle', 'Docker', 'Kubernetes', 'AWS, Azure or Google Cloud'],
  } satisfies NavFeature,
}

export const NAV_RESOURCES = {
  links: RESOURCES_MENU,
  source: { label: 'Source code on GitHub', description: 'Read the code, open an issue or contribute' },
}

/** The bar's trigger labels, the phone menu's button labels and the menus' accessible names. */
export const NAV_LABELS = {
  menus: { platform: 'Platform', migrate: 'Migrate', run: 'Run it', resources: 'Resources' },
  docs: 'Docs',
  openMenu: 'Open menu',
  closeMenu: 'Close menu',
  home: 'UserTasks home',
  more: 'More platform pages',
} as const
