import type { DocPageDef, DocSectionDef } from './types'
import { GETTING_STARTED_PAGES } from './content/getting-started'
import { WORKFLOW_PAGES } from './content/workflows'
import { DOCUMENT_PAGES } from './content/documents'
import { MEDIA_PAGES } from './content/media'
import { TASK_PAGES } from './content/tasks'
import { FORM_WIZARD_PAGE } from './content/form-wizard'
import { APPS_PAGE } from './content/apps'
import { SURVEY_CONTROLS_PAGE } from './content/survey-controls'
import { ADDRESS_AUTOCOMPLETE_PAGE, ADDRESS_INTEGRATION_PAGES } from './content/address-autocomplete'
import { INFOPATH_IMPORT_PAGE } from './content/infopath-import'
import { NINTEX_IMPORT_PAGE } from './content/nintex-import'
import { PDF_IMPORT_PAGE } from './content/pdf-import'
import { INTEGRATION_PAGES } from './content/integrations'
import { GITHUB_CONNECTOR_PAGE } from './content/connector-github'
import { AZURE_CONNECTOR_PAGE } from './content/azure-connector'
import { AWS_CONNECTOR_PAGE } from './content/connector-aws'
import { BUILDING_BLOCK_PAGES } from './content/building-blocks'
import { GOVERNANCE_PAGES } from './content/governance'
import { AI_ASSISTANT_PAGES } from './content/ai-assistants'
import { TUTORIAL_PAGES } from './content/tutorials'
import { API_PAGES, CLI_PAGES, SDK_PAGES } from './content/developers'
import { EXTENSION_PAGES } from './content/extensions'
import { SHAREPOINT_PAGES } from './content/sharepoint'
import { OBSERVABILITY_PAGES, PROJECT_PAGES, SELF_HOSTING_PAGES } from './content/operations'
import { SERVICE_PAGES, TOPOLOGY_PAGES } from './content/deploy'
import { SELF_HOSTING_GUIDE_PAGES } from './content/self-hosting-guide'

/** The form wizard, survey controls and InfoPath import pages right after Forms. */
function withFormWizard(pages: DocPageDef[]): DocPageDef[] {
  const at = pages.findIndex((page) => page.slug === 'tasks/forms')
  const extra = [FORM_WIZARD_PAGE, SURVEY_CONTROLS_PAGE, ADDRESS_AUTOCOMPLETE_PAGE, INFOPATH_IMPORT_PAGE, PDF_IMPORT_PAGE, NINTEX_IMPORT_PAGE]
  return at < 0 ? [...pages, ...extra] : [...pages.slice(0, at + 1), ...extra, ...pages.slice(at + 1)]
}

/** Sidebar order. Every page belongs to exactly one section. */
export const DOC_SECTIONS: DocSectionDef[] = [
  { title: 'Getting started', pages: GETTING_STARTED_PAGES },
  { title: 'Tutorials', pages: TUTORIAL_PAGES },
  { title: 'Workflows', pages: WORKFLOW_PAGES },
  { title: 'Documents', pages: DOCUMENT_PAGES },
  { title: 'Media (images, audio, video)', pages: MEDIA_PAGES },
  { title: 'Tasks', pages: [...withFormWizard(TASK_PAGES), APPS_PAGE] },
  { title: 'Integrations', pages: [...INTEGRATION_PAGES, GITHUB_CONNECTOR_PAGE, AZURE_CONNECTOR_PAGE, AWS_CONNECTOR_PAGE, ...ADDRESS_INTEGRATION_PAGES] },
  { title: 'SharePoint Server', pages: SHAREPOINT_PAGES },
  { title: 'Building blocks', pages: BUILDING_BLOCK_PAGES },
  { title: 'AI assistant (Agent)', pages: AI_ASSISTANT_PAGES },
  { title: 'Governance and security', pages: GOVERNANCE_PAGES },
  { title: 'API and MCP', pages: API_PAGES, links: [{ title: 'API Explorer', href: '/docs/api-explorer' }] },
  { title: 'CLI, SDK and config', pages: [...CLI_PAGES, ...SDK_PAGES] },
  { title: 'Extensions', pages: EXTENSION_PAGES },
  { title: 'Observability', pages: OBSERVABILITY_PAGES },
  { title: 'Deploy anywhere', pages: TOPOLOGY_PAGES },
  { title: 'Choosing services', pages: SERVICE_PAGES },
  // The overview page first, then the step-by-step guide, then the reference pages.
  { title: 'Self-hosting', pages: [SELF_HOSTING_PAGES[0], ...SELF_HOSTING_GUIDE_PAGES, ...SELF_HOSTING_PAGES.slice(1)] },
  { title: 'Project', pages: PROJECT_PAGES },
]

export const ALL_DOC_PAGES: DocPageDef[] = DOC_SECTIONS.flatMap((section) => section.pages)

const BY_SLUG = new Map(ALL_DOC_PAGES.map((page) => [page.slug, page]))

export function getDocPage(slug: string): DocPageDef | undefined {
  return BY_SLUG.get(slug)
}

export function docHref(slug: string): string {
  return `/docs/${slug}`
}

export function sectionOf(slug: string): DocSectionDef | undefined {
  return DOC_SECTIONS.find((section) => section.pages.some((page) => page.slug === slug))
}

/** Previous and next page in sidebar order. */
export function neighbours(slug: string): { prev?: DocPageDef; next?: DocPageDef } {
  const index = ALL_DOC_PAGES.findIndex((page) => page.slug === slug)
  if (index < 0) return {}
  return { prev: ALL_DOC_PAGES[index - 1], next: ALL_DOC_PAGES[index + 1] }
}

export { LEGACY_DOC_REDIRECTS } from './redirects'
