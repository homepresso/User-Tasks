import { CTA, FACTS_LINE } from './shared'
import type { Block, Faq, Item, Link, PageMeta } from './types'

/**
 * The homepage, in the 9-section order (the plan's 8 plus "modernise"):
 * nav (shared.ts), hero, deploy anywhere, security and control, build
 * business apps, modernise, agents, open source, proof and close.
 *
 * Claims are checked against the code in content/messaging.md (claims
 * register).
 */

export const HOME_META: PageMeta = {
  path: '/',
  title: 'UserTasks: open source business apps you can run anywhere, even offline',
  description: 'Build forms, workflows, approvals and AI-assisted business apps on an open source platform, then run them on-premises, in your own cloud or fully air-gapped. Apache-2.0, self-hosted, no telemetry.',
  socialTitle: 'UserTasks: the workflow platform you can run fully offline',
}

/** Section 2. Hero option B (security-led), chosen by the owner. */
export const HOME_HERO = {
  heading: 'The workflow platform you can run fully offline.',
  /** The closing words drawn in the amber-to-pink gradient (homepage hero only). Must end `heading`. */
  headingAccent: 'run fully offline.',
  intro: 'Build business applications with forms, workflows and agents, then deploy them inside your own walls. Open source, self-hosted, and air-gap ready.',
  primary: CTA.try,
  secondary: CTA.deploy,
  tertiary: CTA.talk,
  facts: FACTS_LINE,
  /** Caption under the interactive walkthrough. */
  walkthroughCaption: 'Try it here: work a request as an approver, or watch the agent build an app from one sentence.',
}

/** Section 3. Leads the page: where it runs comes first. */
export const HOME_DEPLOY: Block & { options: Item[]; sameEverywhere: string; outbound: string; tryFirst: Link & { lead: string } } = {
  heading: 'Run it where your data has to stay.',
  intro: 'You decide where UserTasks runs and what it is allowed to reach. Your data stays in the database and storage you choose.',
  options: [
    { title: 'Air-gapped', body: 'For networks with no internet access. Build a signed offline bundle with one command, verify it, then load it inside the isolated network. Use a local model or no AI at all.', href: '/docs/self-hosting/air-gapped' },
    { title: 'On-premises', body: 'Your servers, your network. Docker Compose or Kubernetes with PostgreSQL, S3-compatible storage, your identity provider and your mail server.', href: '/docs/topologies/on-premises' },
    { title: 'Private cloud', body: 'Your own AWS, Azure or Google Cloud account, with Terraform and Bicep templates and a Helm chart for EKS, AKS and GKE.', href: '/docs/self-hosting/choose' },
    { title: 'Multi-cloud', body: 'Place the database, file storage, keys and secrets with the providers you approve, across clouds and your own data centre. The paid Infrastructure extension adds guided moves with backup and rollback.', href: '/docs/topologies/multi-cloud' },
  ],
  sameEverywhere: 'Same product, same features, in every environment.',
  outbound: 'Self-hosted installs make no outbound calls by default. Integrations and AI providers call out only when you configure them.',
  tryFirst: { lead: 'Want to look around first?', label: 'Try it online in a free sandbox', href: CTA.try.href },
}

/** Section 4. Every capability here is in the claims register. */
export const HOME_SECURITY: Block & { capabilities: Item[]; link: Link } = {
  heading: 'Security you can inspect, not just trust.',
  intro: 'UserTasks runs inside your environment, under your identity provider, with the source code open for your security team to read.',
  capabilities: [
    { title: 'No outbound calls required', body: 'No telemetry, no licence server and no automatic update check. Licences are verified offline. Nothing leaves your network unless you connect it.' },
    { title: 'Your identity provider', body: 'Sign in with SAML 2.0, OIDC or LDAP. Provision people with SCIM 2.0 or sync them from Entra ID, Okta, Google Workspace or LDAP.' },
    { title: 'Roles and permissions', body: 'Custom roles built from fine-grained permissions, plus grants on each workflow, form, data table, report, agent and integration.' },
    { title: 'Audit trail', body: 'A record of who changed what on apps and settings, which you can stream with workflow and API events to Splunk, Datadog, OpenTelemetry or syslog.' },
    { title: 'AI on your terms', body: 'AI stays off until an administrator connects a provider. Use a local model, a cloud model on your own key, or none at all.' },
    { title: 'Signed releases', body: 'Release images are signed with Sigstore and carry an SBOM and build provenance. The installer checks a signed checksum file before it runs anything.' },
  ],
  link: { label: 'Read how UserTasks handles security', href: '/security' },
}

/** Section 5. One tabbed component: a sentence and a real screenshot per tab. */
export const HOME_BUILD: Block & { tabs: Array<Item & { shot: string; alt: string; linkLabel: string }> } = {
  heading: 'Build the apps your teams run on.',
  intro: 'Apps, forms, workflows, tasks, data and integrations share one data model and one permission system.',
  tabs: [
    { title: 'Apps', linkLabel: 'How to build apps', href: '/docs/tasks/apps', shot: 'apps-revenue-crm', alt: 'A Revenue CRM app built in UserTasks, on its Pipeline page: the app menu grouped into Sell, Customers, Insights and Admin, buttons to add a deal, request a quote or close a deal, tiles for open pipeline, weighted pipeline, commit and average deal, and a board of deals by stage with the total for each stage', body: 'Give each team its own app, with pages of KPIs, charts, data grids, boards and task lists. Buttons open forms and start workflows, a click on a record opens it in a side panel, and people only see the data they are already allowed to open.' },
    { title: 'Forms', linkLabel: 'More about forms', href: '/forms', shot: 'forms-preview', alt: 'A capital expenditure request form as the requester sees it, in the company colours and fonts with a logo: project details, line items with a running total of $56,600.00, and cards to pick the asset category', body: 'Lay out forms on a grid with lookups, repeating lists, file uploads and rules, then share them as a link, an embed or a QR code. Every value is checked on the server.' },
    { title: 'Workflows', linkLabel: 'More about workflows', href: '/workflows', shot: 'workflows-designer', alt: 'The workflow designer with a purchase request workflow in swimlanes and the finance approval settings open', body: 'Draw the process with branches, parallel paths, timers, sub-workflows and error paths, then test it with the real forms before you publish.' },
    { title: 'Tasks and approvals', linkLabel: 'More about tasks and approvals', href: '/tasks-and-approvals', shot: 'tasks-queue', alt: 'The task queue with tasks waiting to be accepted by members of the team', body: 'Everything people need to act on lands in one task list, on desktop or phone, with team queues, reminders, escalation and a timeline on every request.' },
    { title: 'Data and reports', linkLabel: 'More about data and reports', href: '/data-and-reports', shot: 'reports-dashboard', alt: 'A saved sales report over a data table: tiles for revenue, orders, average order and largest order, an area chart of revenue by month, a column chart of revenue by region and a donut of revenue by product line', body: 'Keep records in data tables and turn them into saved reports with number tiles, trend, column and donut charts above the grouped rows. Excel and Power BI read the same data through OData.' },
    { title: 'Integrations', linkLabel: 'More about integrations', href: '/connectors', shot: 'integrations', alt: 'The integrations page with database, REST API and connector integrations', body: 'Connect databases, any REST or OData API through OpenAPI import, webhooks and ready-made connectors for common business systems. MCP works in both directions.' },
  ],
}

/**
 * Section 6 (new). Modernise what you already run: four rows, each linking
 * to existing pages. Migration facts come from lib/seo-pages.ts and
 * lib/seo/extensions.ts (freeInCore): the InfoPath and Nintex importers are
 * free in core; list-event triggers, embedded list forms and the SharePoint
 * Designer 2010 importer are the paid SharePoint Server extension (said once).
 */
export const HOME_MODERNISE: Block & { rows: Array<{ title: string; context?: string; body: string; links: Link[] }> } = {
  heading: 'Replace what is retired. Build on what you keep.',
  intro: 'Move the processes your old tools can no longer run, and connect new apps to the systems you already rely on.',
  rows: [
    {
      title: 'Replace SharePoint and Nintex workflows',
      context: 'SharePoint 2010 and 2013 workflows are retired in SharePoint Online, and Microsoft’s July 2027 update removes the 2010 engine, which Nintex for SharePoint runs on, from SharePoint Server Subscription Edition.',
      body: 'Rebuild them as UserTasks workflows and keep SharePoint for content. The Nintex importer is part of the open source platform. The paid SharePoint Server extension adds list-event triggers, forms embedded in lists and libraries, and a SharePoint Designer 2010 importer.',
      links: [
        { label: 'SharePoint workflow migration', href: '/sharepoint-workflow-migration' },
        { label: 'Nintex alternative', href: '/nintex-alternative' },
      ],
    },
    {
      title: 'Migrate InfoPath forms',
      context: 'Microsoft has ended support for InfoPath 2013 and removed InfoPath Forms Services from SharePoint Online.',
      body: 'Upload an .xsn and the importer rebuilds each view as a form, converts rules and validation where they translate, and lists what needs a person. Preview it free, with no account.',
      links: [
        { label: 'Preview an InfoPath form', href: '/infopath' },
        { label: 'InfoPath migration guide', href: '/infopath-migration-guide' },
      ],
    },
    {
      title: 'Build on the systems you already have',
      body: 'Connect process apps to your databases, REST and OData APIs and business systems, and keep the data where it lives.',
      links: [{ label: 'Integrations and API', href: '/connectors' }],
    },
    {
      title: 'Or keep the data in UserTasks',
      body: 'Nowhere to store it yet? Keep records in UserTasks data tables, report on them and read them from Excel through OData.',
      links: [{ label: 'Data and reports', href: '/data-and-reports' }],
    },
  ],
}

/** Section 7. Model providers come from lib/assistants/types.ts (PROVIDER_PRESETS); the list here is the display order. */
export const HOME_AGENTS: Block & { build: Item; work: Item; providers: { lead: string; names: string[]; local: string }; governance: string; link: Link } = {
  heading: 'Agents on both sides of the app.',
  intro: 'One agent helps you build apps. The same agent helps people get their work done inside them. Both run on the model you choose.',
  build: { title: 'Agents that build', body: 'Describe a process in a paragraph. The agent drafts the data table, forms, workflow and report, and you review each draft before anything is published.' },
  work: { title: 'Agents that help people work', body: 'On every screen, people can ask the agent to summarise a request, fill in a form or draft a comment. It acts with their permissions, never more.' },
  providers: {
    lead: 'Works with',
    names: ['OpenAI', 'Anthropic Claude', 'Google Gemini', 'Azure OpenAI', 'xAI Grok', 'Mistral', 'Groq', 'Baseten', 'Ollama', 'any OpenAI-compatible model'],
    local: 'For offline sites, run a local model through Ollama, vLLM or LM Studio and prompts never leave your network.',
  },
  governance: 'Asks before it acts: anything that changes data comes back as a card for a person to confirm, within daily limits and cost caps an administrator sets, and every change is recorded.',
  link: { label: 'See how the agent works', href: '/ai-assistants' },
}

/** Section 8. */
export const HOME_OPEN_SOURCE: Block & { body: string[]; snippet: string; links: Link[]; github: string } = {
  heading: 'Open source, built for developers.',
  body: [
    'UserTasks is licensed under Apache-2.0. Your team can read the code, audit it, run it and change it, and you are never locked in.',
    'Everything in the product is scriptable. Export a workspace as config as code, review changes in a pull request and promote them between environments.',
  ],
  snippet: 'npm install -g @user-tasks/cli\nusertasks login --url https://tasks.example.com\nusertasks config export ./config\nusertasks config diff ./config --exit-code',
  links: [
    { label: 'REST API', href: '/docs/api' },
    { label: 'TypeScript SDK', href: '/docs/sdk' },
    { label: 'MCP server', href: '/docs/mcp' },
    { label: 'CLI', href: '/docs/cli' },
    { label: 'Config as code', href: '/docs/config-as-code' },
  ],
  github: 'View the source on GitHub',
}

/**
 * Section 9. Use-case strip (named gallery packages, no counts), five FAQs
 * at most, then the closing call to action with the two paths.
 */
export const HOME_PROOF: { useCases: Block & { items: Link[]; all: Link }; faqHeading: string; faqs: Faq[]; close: Block & { primary: Link; secondary: Link } } = {
  useCases: {
    heading: 'Start from a working app.',
    intro: 'Install a ready-made app from the gallery and change anything.',
    items: [
      { label: 'IT service desk', href: '/gallery/it-service-desk' },
      { label: 'Employee onboarding', href: '/gallery/employee-onboarding' },
      { label: 'CapEx planning and approvals', href: '/gallery/capex-planning' },
      { label: 'Purchase requisition to PO', href: '/gallery/purchase-requisition-to-po' },
      { label: 'Expense claims', href: '/gallery/expense-claims' },
      { label: 'Contract review and approval', href: '/gallery/contract-review-approval' },
    ],
    all: { label: 'Browse all use cases', href: '/use-cases' },
  },
  faqHeading: 'Common questions',
  faqs: [
    {
      question: 'Does UserTasks need an internet connection?',
        answer: 'No. A self-hosted install makes no outbound calls by default. Integrations, AI providers and the community gallery call out only when an administrator turns them on. Sites with no internet access install from a signed offline bundle.',
    },
    {
      question: 'Is it really open source?',
      answer: 'Yes. The platform is licensed under Apache-2.0: forms, workflows, tasks, data tables, reports, agents, the API and the CLI. Paid extensions for SharePoint Server, infrastructure choice and remote processing, and support plans, are sold separately.',
    },
    {
      question: 'Do we have to use AI?',
      answer: 'No. On a self-hosted install, AI features stay off until an administrator connects a model provider. To keep prompts inside your network, use a local model through Ollama or any OpenAI-compatible server.',
    },
    {
      question: 'What is Try UserTasks?',
      answer: 'A free sandbox on usertasks.com for evaluating the product. Your workspace is kept, but it is for evaluation: do not put production or confidential data in it. When you are ready, export your apps as config as code and deploy them on your own infrastructure.',
    },
    {
      question: 'Is UserTasks ready for production use?',
      answer: 'Yes. UserTasks 1.0 is the first stable release, and releases follow semantic versioning: upgrades within 1.x keep your data, APIs and configuration working, and every database migration is additive. Before each release ships, automated checks install it from scratch with Docker, on Kubernetes, on an isolated network and from the offline bundle. The online sandbox is for evaluation only.',
    },
  ],
  close: {
    heading: 'Evaluate it online. Run it on your own infrastructure.',
    intro: 'Start in the free sandbox, then deploy the same product inside your own network when you are ready.',
    primary: CTA.try,
    secondary: CTA.deploy,
  },
}
