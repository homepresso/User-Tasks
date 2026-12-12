import { AI_ASSISTANTS_PAGE, DATA_REPORTS_PAGE, DOCUMENTS_PAGE, FORMS_PAGE, INFOPATH_PAGE, INTEGRATIONS_PAGE, MEDIA_PAGE, SHAREPOINT_PAGE, TASKS_PAGE, WORKFLOWS_PAGE } from '@/lib/marketing-pages'
import { SEO_PAGES } from '@/lib/seo-pages'
import { DEPLOY_ANYWHERE } from '@/lib/topologies'
import { USE_CASES } from '@/lib/use-cases'
import { SITE_CONTENT_UPDATED } from '@/lib/seo/site'
import { SHAREPOINT_GET_STARTED, SHAREPOINT_TRIAL } from '@/lib/seo/sharepoint-facts'
import { EXTENSION_DETAIL_IDS, EXTENSIONS_PAGE, EXTENSIONS_UPDATED, extensionById } from '@/lib/seo/extensions'
import { SUPPORT_PAGE, SUPPORT_UPDATED } from '@/lib/seo/support'
import { TRY_HERO, TRY_META } from '@/lib/site-copy/try'
import { DEPLOYMENT_META } from '@/lib/site-copy/deployment'
import { ENTERPRISE_META } from '@/lib/site-copy/enterprise'
import { OPEN_SOURCE_META } from '@/lib/site-copy/open-source'
import { SECURITY_META } from '@/lib/site-copy/security'

/**
 * Every indexable top-level page of the public site, in one list: the
 * sitemap, robots.txt and /llms.txt read it, and the SEO tests check each
 * page has metadata. Gallery, use-case and docs pages are listed from their
 * own registries.
 */

export type PublicPageGroup = 'product' | 'guide' | 'company'

export type PublicPage = {
  path: string
  /** Page heading. */
  title: string
  description: string
  group: PublicPageGroup
  /** YYYY-MM-DD; defaults to SITE_CONTENT_UPDATED. */
  updated?: string
}

export const USE_CASES_INDEX = {
  title: 'Use cases: headless tasks, approvals, AI agents, integrations, surveys, media and migrations',
  description: 'How teams use UserTasks: human tasks inside their own apps, governed approvals, AI agents with human review, an integration hub, customer and employee surveys, quizzes, inspections, event registration and document sign-off on ready-made form controls, records requests and evidence redaction, claims, KYC, call QA and moderation on images, audio and video, and replacing SharePoint, Nintex and K2 workflows.',
}

export const INSTALL_PAGE = {
  title: 'Install UserTasks with one command (Docker): Linux, macOS and Windows',
  description: 'Install self-hosted UserTasks with one line: the installer checks Docker, downloads a signed release, verifies it, generates secrets, starts everything and prints your setup code. Then usertasks upgrade, backup, restore and uninstall.',
}

export const CONTACT_PAGE = {
  title: 'Contact UserTasks',
  description: 'Contact UserTasks about workflow automation, BPM, on-premises deployment, SharePoint, InfoPath, K2 or Nintex migration, integrations, and enterprise requirements.',
}

/** A revamped page from lib/site-copy, its title without the brand suffix. */
const sitePage = (meta: { path: string; title: string; description: string }) => ({ path: meta.path, title: meta.title.replace(/ \| UserTasks$/, ''), description: meta.description })

const product = (page: { slug: string; title: string; description: string }): PublicPage => ({ path: `/${page.slug}`, title: page.title, description: page.description, group: 'product' })

export const PUBLIC_PAGES: PublicPage[] = [
  product(WORKFLOWS_PAGE),
  product(FORMS_PAGE),
  product(TASKS_PAGE),
  product(AI_ASSISTANTS_PAGE),
  product(DATA_REPORTS_PAGE),
  product(INTEGRATIONS_PAGE),
  product(DOCUMENTS_PAGE),
  product(MEDIA_PAGE),
  product(DEPLOY_ANYWHERE),
  { ...product(INFOPATH_PAGE), updated: INFOPATH_PAGE.updated },
  { ...product(SHAREPOINT_PAGE), updated: SHAREPOINT_PAGE.updated },
  ...SEO_PAGES.map((page): PublicPage => ({ path: `/${page.slug}`, title: page.title, description: page.description, group: 'guide', updated: page.updated })),
  { path: '/use-cases', title: USE_CASES_INDEX.title, description: USE_CASES_INDEX.description, group: 'guide' },
  { path: '/gallery', title: 'Package gallery', description: 'Ready-made workflow packages to install: forms, workflows, data tables and reports for HR, finance, IT, operations and customer teams.', group: 'product' },
  { path: '/docs', title: 'UserTasks documentation', description: 'Guides and reference for the UserTasks workflow engine: designer, nodes, expressions, tasks, integrations, decision tables, agents, governance, REST API, MCP, CLI, log export and self-hosting.', group: 'company' },
  { path: '/install', title: INSTALL_PAGE.title, description: INSTALL_PAGE.description, group: 'company' },
  { path: TRY_META.path, title: TRY_HERO.heading, description: TRY_META.description, group: 'company' },
  { ...sitePage(OPEN_SOURCE_META), group: 'company' },
  { ...sitePage(DEPLOYMENT_META), group: 'product' },
  { ...sitePage(SECURITY_META), group: 'product' },
  { ...sitePage(ENTERPRISE_META), group: 'company' },
  { path: SHAREPOINT_GET_STARTED.path, title: SHAREPOINT_GET_STARTED.title, description: SHAREPOINT_GET_STARTED.description, group: 'product' },
  { path: SHAREPOINT_TRIAL.path, title: SHAREPOINT_TRIAL.title, description: SHAREPOINT_TRIAL.description, group: 'product' },
  { path: EXTENSIONS_PAGE.path, title: EXTENSIONS_PAGE.title, description: EXTENSIONS_PAGE.description, group: 'product', updated: EXTENSIONS_UPDATED },
  ...EXTENSION_DETAIL_IDS.map((id): PublicPage => { const extension = extensionById(id); return { path: extension.href, title: extension.page.title, description: extension.page.description, group: 'product', updated: EXTENSIONS_UPDATED } }),
  { path: SUPPORT_PAGE.path, title: SUPPORT_PAGE.title, description: SUPPORT_PAGE.description, group: 'product', updated: SUPPORT_UPDATED },
  { path: '/contact', title: CONTACT_PAGE.title, description: CONTACT_PAGE.description, group: 'company' },
]

export function useCasePages(): PublicPage[] {
  return USE_CASES.map((useCase) => ({ path: `/use-cases/${useCase.slug}`, title: useCase.title, description: useCase.description, group: 'guide' }))
}

export function pageUpdated(page: PublicPage): string {
  return page.updated ?? SITE_CONTENT_UPDATED
}
