import { CTA } from './shared'
import type { Block, Faq, Item, Link, PageMeta } from './types'

/**
 * /security. Only what the code does today: every statement maps to the
 * claims register in content/messaging.md (file:line evidence from the
 * Phase 0 audit). Never: "full" or
 * "complete" audit log, government regions, certifications, pen-test results.
 */

export const SECURITY_META: PageMeta = {
  path: '/security',
  title: 'Security: self-hosted, no telemetry, your identity provider | UserTasks',
  description: 'How UserTasks keeps your data in your environment: no telemetry or licence server, SAML, OIDC, LDAP and SCIM, role-based permissions, an audit trail, AI off by default and signed releases.',
}

export const SECURITY_HERO = {
  heading: 'Security that stays inside your walls.',
  intro: 'UserTasks runs on infrastructure you control, signs people in through your identity provider, and keeps its source code open so your security team can check every claim on this page.',
  primary: CTA.deploy,
  secondary: CTA.talk,
}

export const SECURITY_SECTIONS: Array<Block & { points: Item[] }> = [
  {
    heading: 'Architecture and data flow',
    intro: 'Your data lives in the PostgreSQL database and file storage you run. There is no UserTasks service in the middle.',
    points: [
      { title: 'Self-hosted', body: 'The app, the database, file storage and background workers all run in your environment: on your servers, in your cloud account or on an isolated network.' },
      { title: 'No outbound calls by default', body: 'A self-hosted install sends no telemetry, has no licence server and does not check for updates on its own. The community gallery index (GALLERY_INDEX_URL) and Google Fonts downloads (FONTS_REMOTE=on) stay off until an administrator turns them on. Integrations and AI providers call out only once they are configured.' },
      { title: 'Offline licences', body: 'Licences for paid extensions are verified offline with an Ed25519 signature against a key built into the app.' },
      { title: 'Tenant isolation', body: 'Each workspace is isolated in the database with PostgreSQL row-level security.' },
      { title: 'Secrets encrypted at rest', body: 'Connector credentials and other secrets are encrypted with AES-256-GCM. Keep the keys in AWS KMS, Azure Key Vault, Google Cloud KMS or HashiCorp Vault if you prefer, and rotate them.' },
      { title: 'Hardened web layer', body: 'A Content Security Policy, HSTS and frame protection on every response, and rate limits on sign-in and the API.' },
    ],
  },
  {
    heading: 'Identity',
    intro: 'People sign in through the identity provider you already run.',
    points: [
      { title: 'Single sign-on', body: 'SAML 2.0 and OIDC, with presets for Entra ID, AD FS, Okta, Google, Keycloak, Shibboleth, OneLogin and PingFederate. Assertions must be signed and are checked against replay.' },
      { title: 'LDAP and Active Directory', body: 'Sign in with directory credentials over LDAPS or StartTLS, and sync users and groups from LDAP.' },
      { title: 'Provisioning', body: 'SCIM 2.0 for users and groups, and directory sync from Entra ID, Okta and Google Workspace.' },
    ],
  },
  {
    heading: 'Access control',
    points: [
      { title: 'Roles', body: 'Built-in and custom roles, made from fine-grained permissions.' },
      { title: 'Per-object grants', body: 'Grant view, edit, delete or run on each workflow, form, data table, report, agent and integration.' },
      { title: 'API keys and OAuth', body: 'API keys and OAuth clients carry their own scopes and permissions, and failed API key sign-ins are recorded.' },
    ],
  },
  {
    heading: 'Audit and monitoring',
    points: [
      { title: 'Audit trail', body: 'Changes to apps, settings and permissions are recorded with who made them and what changed. Regular users cannot edit or delete the records.' },
      { title: 'Export to your SIEM', body: 'Stream audit, workflow and API events to Splunk, Datadog, OpenTelemetry, syslog over TLS, a webhook, or your cloud provider’s log service.' },
    ],
  },
  {
    heading: 'AI controls',
    intro: 'AI is optional, and you decide which model it uses.',
    points: [
      { title: 'Off by default', body: 'On a self-hosted install, the agent and AI workflow steps stay off until an administrator connects a model provider.' },
      { title: 'Your model', body: 'Use a local model through Ollama or any OpenAI-compatible server, or a cloud provider on your own key: OpenAI, Anthropic Claude, Google Gemini, Azure OpenAI, xAI Grok, Mistral, Groq or Baseten.' },
      { title: 'Asks before it acts', body: 'The agent works with the permissions of the person using it. Anything that changes data is proposed as a card for that person to confirm.' },
      { title: 'Limits', body: 'Administrators set daily limits and cost caps. Calls to private network addresses are blocked unless an administrator allows them.' },
    ],
  },
  {
    heading: 'Supply chain',
    points: [
      { title: 'Signed images', body: 'Release container images are signed with Sigstore cosign. Verify the signature before you deploy.' },
      { title: 'SBOM and provenance', body: 'Release images carry an SBOM and build provenance attestations. The offline bundle includes an SPDX SBOM for every image.' },
      { title: 'Pinned dependencies', body: 'Third-party container images are pinned by digest in the Compose files and the Helm chart, base images in the Dockerfile are pinned, and every GitHub Action in the build and release workflows is pinned to a commit.' },
      { title: 'Verified installer', body: 'The installer checks an Ed25519-signed checksum file before it runs anything, and pins the release image by digest.' },
      { title: 'Open source', body: 'The whole platform is Apache-2.0. Build the image yourself from source if your policy requires it.' },
    ],
  },
]

/** Stated once on the page, under Identity. */
export const SECURITY_SSO_NOTE = 'Single sign-on, LDAP sign-in and SCIM use the built-in authentication provider, which is the default for the standard self-hosted install.'

export const SECURITY_DISCLOSURE: Block & { link: Link; emailLabel: string; email: string; emailNote: string; policy: Link } = {
  heading: 'Reporting a vulnerability',
  intro: 'Report security issues privately through GitHub private vulnerability reporting, or by email. Please do not open a public issue, pull request or discussion.',
  link: { label: 'Report a vulnerability on GitHub', href: 'https://github.com/homepresso/User-Tasks/security/advisories/new' },
  emailLabel: 'Email',
  email: 'support@usertasks.com',
  emailNote: 'Start the subject with "Security".',
  policy: { label: 'Read the security policy', href: 'https://github.com/homepresso/User-Tasks/blob/main/SECURITY.md' },
}

/**
 * The data-flow picture at the top of /security: what runs inside your
 * environment, and what may call out only once an administrator turns it on
 * (docs/self-hosting.md "Outbound calls (off by default)").
 */
export const SECURITY_BOUNDARY = {
  heading: 'What runs where',
  intro: 'Everything UserTasks needs runs inside your environment. The services outside the line are reached only when an administrator configures them.',
  inside: {
    label: 'Your environment',
    items: [
      { title: 'App and API', body: 'Forms, workflows, tasks, the REST API and the MCP server.' },
      { title: 'Background worker', body: 'Runs workflows, timers, integrations and log export.' },
      { title: 'PostgreSQL', body: 'Your data, isolated per workspace with row-level security.' },
      { title: 'File storage', body: 'Uploads and generated documents, on disk or in your object store.' },
      { title: 'Identity provider', body: 'Your SAML, OIDC or LDAP directory signs people in.' },
      { title: 'Local models', body: 'Optional: Ollama or another OpenAI-compatible server on your network.' },
    ] as Item[],
  },
  outside: {
    label: 'Off until an administrator turns it on',
    items: [
      { title: 'Cloud AI providers', body: 'On your own key.' },
      { title: 'Integrations', body: 'The systems you connect.' },
      { title: 'Community gallery', body: 'GALLERY_INDEX_URL' },
      { title: 'Google Fonts', body: 'FONTS_REMOTE=on' },
    ] as Item[],
  },
  never: 'Never: telemetry, licence checks or update checks to UserTasks.',
}

export const SECURITY_FAQS: Faq[] = [
  { question: 'Does UserTasks send any data to you?', answer: 'No. A self-hosted install sends no telemetry and has no licence server. It contacts other services only when an administrator configures an integration, an AI provider or the community gallery.' },
  { question: 'Can we run it with no internet access?', answer: 'Yes. Install it from a signed offline bundle, use a local model or no AI, and upgrade the same way.' },
  { question: 'Can we review the code?', answer: 'Yes. The platform is open source under Apache-2.0, so your team can read and audit every line, and build the image from source.' },
  { question: 'Who runs the sandbox on usertasks.com?', answer: 'We do. Try UserTasks is a sandbox for evaluation. Do not put production or confidential data in it. For your real data, run UserTasks on your own infrastructure.' },
]
