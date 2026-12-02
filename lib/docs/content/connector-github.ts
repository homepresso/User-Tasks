import type { DocPageDef } from '../types'

export const GITHUB_CONNECTOR_PAGE: DocPageDef = {
  slug: 'integrations/github',
  title: 'GitHub connector',
  description: 'Manage GitHub repositories, issues, pull requests, Actions, releases, environments, teams and webhooks from workflows, agents, the API and MCP, with a personal access token or a GitHub App.',
  tocDepth: 2,
  body: `
The **GitHub** connector gives workflows, agents, the API, MCP and the CLI about 180 ready-made GitHub actions: repositories and their settings, branches and protection, files, issues, pull requests, releases, Actions (runs, logs, secrets, variables), environments and deployment approvals, organizations, teams, webhooks, search and security alerts. It works with github.com, GitHub Enterprise Server and GHE.com.

Typical uses:

- An approval workflow that creates a repository from a template, adds the requesting team and sets branch protection after a manager approves.
- Running a deploy workflow (**Run Workflow (Dispatch)**), waiting for it, and approving the protected environment from a UserTasks task.
- An agent that triages new issues (labels, assignees, comments) and asks a person before it does anything destructive.
- Rotating an Actions secret from a secret-rotation workflow.

## Set up

1. Go to **Integrations → Connectors** and choose **GitHub**.
2. Leave **GitHub server URL** empty for github.com. For GitHub Enterprise Server enter the server address, for example \`https://github.example.com\` (\`/api/v3\` is added for you). For GHE.com enter \`https://<name>.ghe.com\`.
3. Optional: set **Default owner**, **Default repository** and **Default organization**. Actions use them when their \`owner\`, \`repo\` or \`org\` input is empty.
4. Choose **Authentication** and fill in the credentials (below).
5. Click **Test connection**.

::image connector-github | The GitHub connector dialog: Authentication set to a personal access token (masked), an optional webhook secret, the server URL left empty for github.com and the default owner | The GitHub connector with a personal access token. Saved secrets are masked.

### GitHub App (recommended)

A GitHub App gets short-lived installation tokens, is installed on only the repositories it needs, and its actions show as the App in GitHub's audit log.

1. In GitHub, go to **Settings → Developer settings → GitHub Apps → New GitHub App** (for an organization: the organization's **Settings → Developer settings**). A webhook URL is not required.
2. Give it the permissions you need (see [Permissions](#permissions)), then **Create GitHub App**.
3. Note the **App ID**. Under **Private keys**, click **Generate a private key** and keep the downloaded \`.pem\` file.
4. **Install App** on the account or organization, and choose the repositories. The installation ID is the number at the end of the installation's **Configure** page URL (\`…/settings/installations/12345678\`).
5. In UserTasks, choose **GitHub App**, enter the App ID and installation ID and paste the whole \`.pem\` file into **App private key**.

UserTasks signs a 10-minute RS256 JWT with the key, exchanges it for an installation token and reuses the token until a minute before it expires. A token GitHub rejects is replaced once automatically. The key is stored encrypted and is never shown again or logged.

### Personal access token

Create a **fine-grained** token (**Settings → Developer settings → Personal access tokens → Fine-grained tokens**): choose the resource owner, select only the repositories it needs and grant the permissions below. Classic tokens work too; they need the \`repo\` scope, and \`workflow\`, \`admin:org\` or \`delete_repo\` for those actions. For an organization that uses SAML single sign-on, authorize the token for the organization. **Test connection** shows the token's expiry date when GitHub reports one.

## Permissions

Grant only what your workflows use.

| Area | GitHub App / fine-grained permission |
|---|---|
| Everything | Repository **Metadata: read** |
| Files, branches, tags, releases | **Contents**: read, or write to change |
| Issues, labels, milestones | **Issues**: read or write |
| Pull requests and reviews | **Pull requests**: read or write |
| Workflows, runs, logs, artifacts | **Actions**: read; write to run, re-run, cancel, enable or delete |
| Actions secrets / variables | **Secrets** / **Variables**: write (repository or organization) |
| Environments, deployment approvals | **Environments** and **Deployments**: write |
| Commit statuses, check runs | **Commit statuses**: write; **Checks**: read |
| Repository settings, collaborators, branch protection, rulesets, deleting repositories | **Administration**: write |
| Webhooks | **Webhooks**: write (repository or organization) |
| Members, invitations, teams | Organization **Members**: read or write |
| Security alerts | **Dependabot alerts**, **Code scanning alerts**, **Secret scanning alerts**: read |

## Connection test

**Test connection** calls \`GET /user\` (token) or \`GET /installation/repositories\` (App), then checks that the default repository and organization are visible. The message says which problem it found:

- **bad credentials**: the token or App key is wrong, expired or revoked;
- **installation not found**: the installation ID is wrong or the App was uninstalled;
- **missing permission**: GitHub's \`X-Accepted-GitHub-Permissions\` header names what is missing;
- **not found**: the repository does not exist, or the credentials cannot see it (GitHub answers 404 for private resources you have no access to);
- **SSO**: the organization requires the token to be authorized for SAML single sign-on;
- **could not reach**: the server URL is wrong, or a GitHub Enterprise Server on a private network is not allowed by \`EGRESS_PRIVATE_ALLOW\`.

## Safety

Every action has a **risk**: **Read**, **Write** or **Destructive**. Destructive actions delete things (repositories, branches, files, releases, runs, labels), change who has access (collaborators, members, invitations, teams, team repositories, branch protection, rulesets, environments, webhooks), write secrets, approve deployments, or are open-ended (**Call Any GitHub REST API**, **GitHub GraphQL Query**).

- **Agents** always ask a person before a destructive action runs: the run pauses and the reviewer gets an Approve / Reject task. This cannot be turned off for that tool. With **Every tool that changes data** on, read actions run without approval.
- **MCP**: \`integrations_execute_reference\` refuses a destructive reference unless the call includes \`confirm: true\`.
- **Secrets** are encrypted on the server with GitHub's public key for the repository, organization or environment (a libsodium sealed box) before they are sent. The plain value is never stored, never logged and never returned. GitHub itself never returns secret values. Inputs that carry secrets (\`secret_value\`, \`webhook_secret\`) are masked in the integration call log.
- **Secret scanning alerts** are listed with the leaked values hidden.
- \`owner\`, \`repo\`, \`org\`, \`team_slug\` and \`username\` must be single names. A value with \`/\` is refused, so an input cannot point a call at another API.

::image agent-connector-tools | An agent's Tools tab with five GitHub references: list issues and get issue, add labels and create an issue comment marked as writing data, and delete branch marked destructive, approved by a person on every call | An agent's GitHub tools. Delete branch is destructive, so a person approves every call.

## How calls behave

- **Paging**: list actions take \`per_page\` (up to 100) and \`page\`, and return \`items\`, \`count\`, \`next_page\` and \`has_more\` (and \`total_count\` where GitHub reports it). Set \`all_pages\` to follow GitHub's \`Link\` header and return every item up to \`max_items\` (default 1,000, at most 5,000, 50 pages).
- **Rate limits**: when GitHub answers with its primary or secondary rate limit (403 or 429 with \`Retry-After\` or \`X-RateLimit-Reset\`), the call waits and retries if the wait is under a minute and fits the call's timeout. Otherwise it fails with \`error_code\` \`rate_limited\` and the time the limit resets. 502, 503 and 504 answers are retried for reads only.
- **Errors**: a failed call returns GitHub's status and body, plus \`error_code\` (\`bad_credentials\`, \`missing_permission\`, \`forbidden\`, \`not_found\`, \`validation_failed\`, \`conflict\`, \`rate_limited\`, \`server_error\`), GitHub's request ID, and an \`error_message\` that says what to fix. Validation errors list the fields GitHub rejected.
- **Files**: **Create Or Update File** takes plain text (or base64 with \`content_encoding: base64\`), and looks up the current file's sha when you leave \`sha\` empty, so one action both creates and updates. **Get File Contents** returns the text in \`decoded_content\`.
- **Branches and tags** start from \`from_ref\` (a branch, tag or commit; default: the default branch) unless you pass an exact \`sha\`.
- **Set … Variable** updates a variable, or creates it when it does not exist.
- **Logs, archives and artifacts** return a \`download_url\` that GitHub expires after about a minute, instead of the file.
- **Arrays** (labels, assignees, reviewers, topics, events, repository IDs) accept a JSON array or comma-separated text.

## GitHub webhooks as a workflow trigger

A GitHub webhook can start a workflow that has a **Webhook** trigger.

1. On the GitHub connector, set **Webhook secret** to a long random value.
2. Create the workflow with a **Webhook** trigger and note its webhook slug.
3. In GitHub, add a webhook (repository or organization **Settings → Webhooks**, or the **Create Repository Webhook** action) with:
   - **Payload URL**: \`https://<your UserTasks address>/api/webhooks/github/<integration id>?hook=<webhook slug>\`. Add \`&events=push,pull_request\` to start the workflow for only those events.
   - **Content type**: \`application/json\`.
   - **Secret**: the same webhook secret.

Every delivery is checked against \`X-Hub-Signature-256\` before it is read. Unsigned or wrongly signed deliveries get 401. Each \`X-GitHub-Delivery\` starts at most one run, so a redelivery of a processed delivery is acknowledged and ignored. On a self-hosted install with the default in-memory cache, this check is per server instance. Configure a shared cache (Postgres or Redis) to dedupe across instances. \`ping\` events are answered without starting anything.

The run gets the payload's fields as variables, plus \`github_event\`, \`github_delivery\`, \`github_action\`, \`github_repository\` and \`github_sender\`. The webhook's payload mappings apply as usual.

## Example: approved repository creation

1. **Form** trigger: team, repository name, visibility.
2. **Approval** task for the platform team.
3. **Call Reference → GitHub: Create Repository From Template** with \`template_owner: acme\`, \`template_repo: service-template\`, \`owner: acme\`, \`name: {{form.repo_name}}\`, \`private: true\`.
4. **GitHub: Add Or Update Team Repository** with \`team_slug: {{form.team}}\`, \`permission: maintain\`.
5. **GitHub: Update Branch Protection** on \`main\` with a \`protection\` object that requires one review and the \`ci\` check.

## Limits and what is not included

- Release asset uploads (they use a separate upload host) and Git LFS are not included. Use **Call Any GitHub REST API** for other REST endpoints on the same server.
- GitHub Projects, Codespaces, Packages and Copilot management are not included as actions. Use **GitHub GraphQL Query** or **Call Any GitHub REST API**.
- Dependabot, code scanning and secret scanning alerts are read-only.

## Actions

::connector-actions github
`,
}
