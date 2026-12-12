import type { ConnectorDefinition } from '../registry'
import { normalizeGitHubApiBase } from '../github/endpoints'
import { GITHUB_REFERENCE_TEMPLATES } from '../github/templates'

/**
 * GitHub (github.com, GitHub Enterprise Server, GHE.com): repositories,
 * issues, pull requests, Actions, environments, organizations and teams,
 * webhooks, search and security alerts. Runs through the GitHub executor
 * (lib/connectors/github/executor): personal access token or GitHub App.
 */
export const githubConnector: ConnectorDefinition = {
  key: 'github',
  name: 'GitHub',
  description: 'Manage repositories, issues, pull requests, Actions, releases, environments, teams and webhooks on GitHub or GitHub Enterprise',
  category: 'productivity',
  icon: 'Workflow',
  color: '#24292F',
  docsUrl: 'https://docs.github.com/en/rest',
  recommendedPermissions: {
    title: 'Recommended GitHub App / fine-grained token permissions',
    items: [
      'Repository → Metadata: read (always required)',
      'Repository → Contents: read (write to commit files, create branches, tags and releases)',
      'Repository → Issues and Pull requests: read or write',
      'Repository → Actions: read (write to run, re-run or cancel workflows); Secrets / Variables / Environments: write only if workflows manage them',
      'Repository → Deployments and Commit statuses: write for deployment workflows',
      'Repository → Administration: write only for repository settings, collaborators, branch protection, rulesets and deleting repositories',
      'Repository → Webhooks: write only to manage webhooks; Dependabot alerts / Code scanning alerts / Secret scanning alerts: read for security reports',
      'Organization → Members: read (write to invite or remove members and manage teams); Administration / Secrets / Variables / Webhooks: only when used',
    ],
    note: 'Prefer a GitHub App installed on only the repositories it needs (short-lived tokens, per-installation scope). A fine-grained personal access token limited to selected repositories is the next best; classic tokens need repo (and admin:org / workflow) scopes. Destructive actions (deletes, access and protection changes, secrets, deployment approvals) always need a person\'s approval when an agent calls them.',
  },
  fields: [
    {
      key: 'server_url',
      label: 'GitHub server URL',
      type: 'text',
      placeholder: 'https://github.com',
      validation: { type: 'url' },
      helpText: 'Leave empty for github.com. GitHub Enterprise Server: https://github.example.com (the /api/v3 path is added for you). GHE.com: https://example.ghe.com.',
    },
    {
      key: 'owner',
      label: 'Default owner',
      type: 'text',
      placeholder: 'my-org',
      helpText: 'User or organization used when an action\'s owner is left empty.',
    },
    {
      key: 'repo',
      label: 'Default repository',
      type: 'text',
      placeholder: 'my-repo',
      helpText: 'Repository used when an action\'s repo is left empty.',
    },
    {
      key: 'org',
      label: 'Default organization',
      type: 'text',
      placeholder: 'my-org',
      helpText: 'Organization used by organization, team and member actions when org is left empty.',
    },
  ],
  credentialFields: [
    {
      key: 'auth_mode',
      label: 'Authentication',
      type: 'select',
      required: true,
      defaultValue: 'pat',
      options: [
        { value: 'pat', label: 'Personal access token (fine-grained or classic)' },
        { value: 'app', label: 'GitHub App (installation token)' },
      ],
    },
    {
      key: 'token',
      label: 'Personal access token',
      type: 'password',
      placeholder: 'github_pat_…',
      visibleWhen: { field: 'auth_mode', equals: 'pat' },
      requiredWhen: { field: 'auth_mode', equals: 'pat' },
      setupHint: 'GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens. Choose the resource owner, select only the repositories it needs and grant the permissions listed under Recommended permissions.',
    },
    {
      key: 'app_id',
      label: 'App ID or client ID',
      type: 'text',
      placeholder: '123456',
      visibleWhen: { field: 'auth_mode', equals: 'app' },
      requiredWhen: { field: 'auth_mode', equals: 'app' },
      helpText: 'On the App\'s settings page (General → About).',
    },
    {
      key: 'installation_id',
      label: 'Installation ID',
      type: 'text',
      placeholder: '12345678',
      visibleWhen: { field: 'auth_mode', equals: 'app' },
      requiredWhen: { field: 'auth_mode', equals: 'app' },
      helpText: 'The number at the end of the installation\'s Configure page URL (…/settings/installations/12345678).',
    },
    {
      key: 'private_key',
      label: 'App private key (PEM)',
      type: 'textarea',
      placeholder: '-----BEGIN RSA PRIVATE KEY-----\n…\n-----END RSA PRIVATE KEY-----',
      visibleWhen: { field: 'auth_mode', equals: 'app' },
      requiredWhen: { field: 'auth_mode', equals: 'app' },
      helpText: 'App settings → Private keys → Generate a private key; paste the whole .pem file. Stored encrypted, never shown again.',
    },
    {
      key: 'webhook_secret',
      label: 'Webhook secret (optional)',
      type: 'password',
      helpText: 'For the GitHub webhook trigger: the secret set on the GitHub webhook. Deliveries are verified with X-Hub-Signature-256.',
    },
  ],
  webhook: {
    path: '/api/webhooks/github/{integration_id}?hook=<workflow webhook slug>',
    secretField: 'webhook_secret',
    note: 'For Webhook-triggered workflows: add it as a webhook on the repository or organization (content type application/json, add &events=push,pull_request to filter) with the same Webhook secret.',
    docsPath: '/docs/integrations/github',
  },
  referenceTemplates: GITHUB_REFERENCE_TEMPLATES,
  buildIntegrationConfig: (config, credentials) => {
    const apiBase = normalizeGitHubApiBase(config.server_url)
    const app = credentials.auth_mode === 'app'
    return {
      base_url: apiBase,
      auth_type: 'bearer',
      auth_config: {
        _executor: 'github',
        auth_mode: app ? 'app' : 'pat',
        api_base_url: apiBase,
        ...(app
          ? { app_id: String(credentials.app_id ?? '').trim(), installation_id: String(credentials.installation_id ?? '').trim(), private_key: credentials.private_key }
          : { token: credentials.token }),
        ...(credentials.webhook_secret ? { webhook_secret: credentials.webhook_secret } : {}),
      },
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
    }
  },
}
