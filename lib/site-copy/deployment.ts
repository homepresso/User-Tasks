import { CTA } from './shared'
import type { Block, Faq, Item, Link, PageMeta } from './types'

/**
 * /deployment: every way to run UserTasks, each with a short "how it works"
 * and links to the install guides. Air-gapped has its own subsection.
 * /deploy-anywhere (the detailed topology guide) stays and is linked from here.
 *
 * Free vs paid (docs/infrastructure-add-on.md): the open source edition runs
 * any configuration and every provider; the paid Infrastructure extension adds
 * guided provider switches with backup and rollback, and installing onto
 * separated services. Say that, and no more, about the extension.
 */

export const DEPLOYMENT_META: PageMeta = {
  path: '/deployment',
  title: 'Deploy UserTasks: air-gapped, on-premises, private cloud or multi-cloud | UserTasks',
  description: 'Run UserTasks air-gapped from a signed offline bundle, on your own servers with Docker or Kubernetes, or in your own AWS, Azure or Google Cloud account. Same product in every environment.',
}

export const DEPLOYMENT_HERO = {
  heading: 'Deploy UserTasks where your data has to stay.',
  intro: 'UserTasks is self-hosted software. You choose the servers, the network, the database and what it is allowed to reach. The product and its features are the same in every environment.',
  primary: CTA.deploy,
  secondary: CTA.talk,
}

export const DEPLOYMENT_OPTIONS: Array<Item & { how: string[]; links: Link[] }> = [
  {
    title: 'On-premises',
    body: 'Run UserTasks on your own servers, inside your own network.',
    how: [
      'Install with one command on Linux, macOS or Windows, or with Docker Compose.',
      'The standard stack bundles PostgreSQL, file storage, sign-in, live updates and the background worker.',
      'Connect your identity provider (Entra ID, AD FS, Okta, Keycloak or any SAML or OIDC provider), LDAP and your SMTP server.',
    ],
    links: [
      { label: 'Install guide', href: '/install' },
      { label: 'On-premises topology', href: '/docs/topologies/on-premises' },
      { label: 'Requirements', href: '/docs/self-hosting/requirements' },
    ],
  },
  {
    title: 'Kubernetes',
    body: 'Run UserTasks on your own cluster with the Helm chart.',
    how: [
      'The chart includes autoscaling, disruption budgets, ingress or Gateway API routes, and jobs for migrations and the first admin account.',
      'Read secrets from External Secrets or the Secrets Store CSI driver.',
      'Example values for EKS, AKS, GKE and on-premises clusters.',
    ],
    links: [{ label: 'Kubernetes guide', href: '/docs/self-hosting/kubernetes' }],
  },
  {
    title: 'Private cloud',
    body: 'Run UserTasks in your own AWS, Azure or Google Cloud account, under your own identities and policies.',
    how: [
      'Terraform for AWS, Azure and Google Cloud, and Bicep for Azure.',
      'Use managed PostgreSQL, object storage, key management and secret stores from your provider.',
      'Sign in to the database with cloud identities where your provider supports it.',
    ],
    links: [
      { label: 'AWS', href: '/docs/self-hosting/aws' },
      { label: 'Azure', href: '/docs/self-hosting/azure' },
      { label: 'Google Cloud', href: '/docs/self-hosting/google-cloud' },
    ],
  },
  {
    title: 'Multi-cloud and hybrid',
    body: 'Place each part of UserTasks with the provider you approve: the database in one place, files, keys or secrets in another.',
    how: [
      'Each area (database, sign-in, files, email, background jobs, secrets, cache and key management) is configured on its own.',
      'Keep the app next to its database; move the rest wherever your policies require.',
      'The paid Infrastructure extension adds guided moves between providers, with a backup before each move and rollback.',
    ],
    links: [
      { label: 'Multi-cloud topology', href: '/docs/topologies/multi-cloud' },
      { label: 'Hybrid topology', href: '/docs/topologies/hybrid' },
      { label: 'Infrastructure extension', href: '/extensions/infrastructure' },
    ],
  },
]

/** The air-gapped subsection: offline bundle, local models, no licence server. */
export const DEPLOYMENT_AIR_GAPPED: Block & { summary: string; points: Item[]; steps: string; snippetLabel: string; snippet: string; links: Link[] } = {
  heading: 'Air-gapped',
  intro: 'For networks with no internet access at all. UserTasks installs, runs and upgrades without reaching out.',
  /** One line for the rail at the top of the page. */
  summary: 'No internet access at all: a signed offline bundle, local models and no licence server.',
  points: [
    { title: 'Signed offline bundle', body: 'Build the bundle with one command on a connected machine. It contains every container image, the Helm chart, the Compose files, the CLI, the documentation and an SBOM for each image, with signed checksums.' },
    { title: 'Verify before you load', body: 'On the isolated side, check the checksums and the signature against the published key fingerprint, then load the images or push them to your own registry.' },
    { title: 'Local models, or none', body: 'Connect a model served inside your network through Ollama or any OpenAI-compatible server, such as vLLM or LM Studio. Or leave AI off.' },
    { title: 'No licence server', body: 'Licences for paid extensions are verified offline against a built-in key. Nothing calls home to check them.' },
  ],
  steps: 'Build, carry across, verify, load, install. The documentation is served by the app itself, so your team has it offline too.',
  /** The isolated side, as in docs/setup-air-gapped.md: bundle.sh verify, load, up, smoke. */
  snippetLabel: 'On the isolated host, inside the unpacked bundle',
  snippet: './bundle.sh verify --fingerprint "$FINGERPRINT"\n./bundle.sh load\n./bundle.sh up\n./bundle.sh smoke',
  links: [{ label: 'Air-gapped install guide', href: '/docs/self-hosting/air-gapped' }],
}

export const DEPLOYMENT_SAME: Block & { points: string[] } = {
  heading: 'One product in every environment',
  points: [
    'The same image runs on a laptop, a server, a cluster or an isolated network.',
    'Every feature is in every environment. Nothing is reserved for a hosted edition.',
    'Move apps between environments as config as code.',
    'Before each release ships, automated checks install it from scratch with Docker, on Kubernetes, on an isolated network and from the offline bundle.',
  ],
}

export const DEPLOYMENT_TRY: Block & { link: Link } = {
  heading: 'Not ready to install yet?',
  intro: 'Look around in a free online sandbox first, then deploy here when you are ready.',
  link: CTA.try,
}

export const DEPLOYMENT_FAQS: Faq[] = [
  { question: 'What do I need to run UserTasks?', answer: 'A Linux, macOS or Windows machine with Docker for a single-server install, or a Kubernetes cluster for the Helm chart. The requirements page has the details for each option.' },
  { question: 'Can we use our own database?', answer: 'Yes. UserTasks runs on PostgreSQL 15 or later: the bundled database, your own server or a managed service from your cloud provider.' },
  { question: 'How do upgrades work offline?', answer: 'Build a newer bundle on a connected machine, carry it across and run the upgrade from it. The upgrade takes a backup, runs the migrations and checks the instance is healthy.' },
  { question: 'Is there a hosted version for production?', answer: 'No. UserTasks is self-hosted. Try UserTasks on usertasks.com is a free sandbox for evaluation only.' },
]
