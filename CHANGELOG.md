# Changelog

Release notes for self-hosted UserTasks. Each release's installers, image digest and
signatures are listed on its [GitHub release](https://github.com/homepresso/User-Tasks/releases).
Upgrade guide: [Upgrade to a new release](https://usertasks.com/docs/self-hosting/upgrade).

## 1.0.0

UserTasks 1.0.0 follows 0.4.7. The version jumps to 1.0 to mark a stable release. There is
no cross-major break: 0.4.x installs upgrade to 1.0.0 the usual way, every migration is
additive, and extensions that declare `engines.usertasks` ranges such as `>=0.1.0 <2.0.0`
keep loading. The npm packages (`@user-tasks/sdk`, `@user-tasks/cli`, `@user-tasks/admin`,
`@user-tasks/form-control`, `@user-tasks/action`, `@user-tasks/pg-query`) move to 1.0.0 with it.

### Security hardening (December 2026 penetration test)

An external-style penetration test and scale review ran against a self-hosted stack. Every
finding is fixed in this release.

- **Files:** the public `task-files` bucket can no longer be listed, uploaded to or deleted
  from through the storage API. Confidential files (data-table files, agent knowledge,
  workflow files) are now written to a new private bucket, `task-files-private`, and served
  only through the app's `/files` route to members of the owning workspace.
- **Workspace isolation:** row-level security resolves the acting workspace from active
  memberships only. Audit and log tables are writable by the service role only. Reading
  data-table rows needs a data permission (table definitions stay readable for designer
  pickers). Connector credentials are service-role only. Notifications are tenant-scoped.
- **Roles:** a role can't grant more than its creator holds, system roles can't be edited,
  and owner rules are enforced. Nobody can add themselves to a team without
  `team.change_roles`, and team members must be active workspace members. Steps that act as an instance admin need an instance-admin author.
  The instance admin API needs the `instance.admin` capability on API keys and OAuth tokens.
- **Sign-in:** one password policy (at least 10 characters, mixed character classes,
  common passwords refused) for every provider. Changing a password needs the current
  password or a recent recovery link. Self sign-up needs email confirmation. Failed sign-ins
  return one generic message after a fixed delay, with per-address and per-IP throttles.
  Every sign-in path uses one membership check, and invited people join only the workspace
  that invited them.
- **API keys** are looked up by SHA-256 instead of a bcrypt comparison per request. Existing
  keys are upgraded on first use. A burst of wrong keys can no longer stall a server.
- **Injection and parsing:** one parser-based SVG sanitiser (icons are drawn as images),
  per-route Content Security Policy, a ReDoS guard on every regex an author can enter, a
  single guarded CSV writer, bounded unzip for Office files, and prototype-safe path
  handling for packages, layouts and XML.
- **HTTP step logging:** run history keeps only safe header values and masks URL paths and
  secret-shaped body text. Secret headers are scrubbed across the whole run.
- **Email:** an outbound email budget per workspace (invitations, resends, sharing and
  workflow emails). The Send Email step may only send from the platform sender or a verified
  domain, and has a recipient cap. All of these limits are configurable as instance limits.
- **Agent:** Agent runs respect the credential ceiling, and agent data grants and identity
  variables are locked down. Every Agent tool goes through one central permission check.
- **Supply chain:** GitHub Actions and base images are pinned by SHA or digest, the signing
  job is split from the build, and installers verify bundles and set strict file ACLs.

### Scale and performance

- **Per-workspace job cap** in the queue. It switches on automatically once an instance has
  two or more workspaces, so one busy workspace can't starve the others.
- **Request limits:** a body-size cap per route, checked before the body is read. Token
  buckets per request type, caps on server-sent event (SSE) connections, and database
  statement timeouts.
- **Shared cache by default:** rate limits, lockouts and idempotency claims now use Postgres
  (or Redis when `CACHE_REDIS_URL` is set) instead of per-process memory, so they hold
  across app replicas and the worker.
- **Integrations:** pooled provider connections are kept for 60 seconds (it was 4), and a
  shared reference read cache (`REFERENCE_READ_CACHE_MB`, default 48) removes duplicate
  reads across widgets.
- **Large data-table grids:** a time cap and a concurrency cap on grid queries, trigram
  search and cached totals.
- New guide: `docs/self-hosting/scaling.md`, with tiers, replica layout, connection budgets,
  PgBouncer, backups and monitoring, and measured results.
- Installers measure Docker's memory and choose a sizing profile, including a new large-host
  tier.

### Sign-in and accounts

- **"Email me a sign-in link"** next to the password on the login page (magic links).
  Controlled by `AUTH_MAGIC_LINK`. It is hidden for SSO-only workspaces and for directory
  user names.
- **Google sign-in is opt-in:** the "Sign in with Google" button shows only when
  `SSO_GOOGLE=1`, the same way `NEXT_PUBLIC_SSO_MICROSOFT=1` works for Microsoft.
- Styled email templates for Supabase Auth: confirm signup, invite, magic link, password
  reset, email change and reauthentication (`supabase/templates/`).
- Signing in opens the organisation named on the login page. The organisation slug is
  optional.
- Invited sign-ups are created directly in the inviting workspace, with no personal
  workspace.
- Owners of personal workspaces get the Owner role (backfilled by a migration).
- **Personal builder roles:** a role can be limited to building only what its members can
  see (`own_and_shared` asset scope), with an optional right to share what they build.

### Tasks and people

- **My tasks** now also lists tasks that wait for your acceptance (and pending collaborative
  invitations), marked "Waiting for you to accept" with inline Accept and Decline. Team-queue
  and claim tasks stay under **Queued**. The side menu badge and the Home card count them.
- **Out of office and delegation:** people (or their managers) can set out-of-office dates.
  Tasks are routed to a delegate at every assignment path, with a delegation log. Available
  in the UI, REST, MCP and the CLI.
- My tasks lists the current workspace only. The "All organizations" view is retired.
- Escalation to a manager uses the workspace's reporting lines.
- Run views show each person's email to viewers allowed to see members.
- Workflow task actions in apps and forms: complete, claim or reassign a record's open task.
- An org chart person panel with manager actions (out of office, tasks).

### Apps

- **Instant feedback:** buttons, row actions and the reply box can update the page
  optimistically and run their workflow in the background, with a pending tray.
- **Widgets over API references:** data grids, record details, conversations, timelines,
  metrics, KPIs, charts and more can read straight from an API reference. They support
  filtering in memory, lookup, aggregate and computed columns, configurable row limits with
  cursor paging, and Excel or CSV export.
- New widgets: **Composer** (draft an email, text, push or SMS beside a live preview), **task
  list**, **custom component** (web components from the custom control library), **report
  widget**, **agent insights** and a conversation **reply box**.
- Prompts gain sections and steps, file uploads (to the workflow or straight to connector
  storage), rich text, address autocomplete, reference pickers and an email preview step.
- Brand and layout: header styles, colour roles, raster icons, header images, Material icons
  next to lucide, a page refresh button, favourite apps in the side menu, and global search
  over apps and pages.
- Button rules move to the Rules dialog. Hidden buttons keep their position, and rules can
  show messages as a toast, banner or dialog, store outputs and move data between controls.
- Layouts keep widgets of unknown (newer) types as placeholders, so rolling the code back
  never drops them.

### Agents

- **Agent parameters:** typed inputs for agents across every entry point (designer,
  playground, evaluations, Run Agent step, app widget, CLI `agents run`).
- **Agent insights:** usage KPIs, trends, breakdowns and leaderboards, as Home and app
  widgets, through the API and MCP.
- Screen context on app pages (`read_screen`), API references as Agent tools (off by
  default, per profile), and the Agent acts on behalf of the person (their grants and people
  pickers).
- No step limit per request by default. The timeout, token limit and a 200-step safety
  ceiling still apply, and a workspace setting restores a limit.
- Readability checks and automatic layout for workflows, forms and apps. Small-step edits
  (`workflows_patch`, `forms_patch`, `workflows_layout`) are available in the API, MCP, CLI
  and Agent.

### Workflows, data and integrations

- **Firebase connector:** Firestore, Auth, Storage, Realtime Database, Cloud Messaging,
  Functions and Remote Config, with a read-only mode, change-trigger webhooks and "act as the
  signed-in person".
- **One-time secret reveal** for sensitive workflow variables. A child run never inherits
  its caller's in-memory secrets.
- Run history records each step's inputs (redacted and capped).
- New reference wizard for Read operations, and flat object references with picked columns.
- Expressions: `SLICE`, `CHUNK`, per-row time zones, `FORMAT_DATE` in a zone,
  `FROM_LOCAL_TIME`, Modify String `html_to_text`. Schedule triggers accept a simple cron
  expression.
- **Reports:** favourites, Refresh, widget filters (static, me, date ranges, app bindings)
  and value formats on summary charts.
- Saved workspace themes ("Save as new theme"), a theme designer with sidebar patterns, and a
  new **UserTasks** preset.

### Self-hosting

- **No outbound calls by default:** self-hosted instances no longer fetch the community
  gallery index or download Google Fonts unless you turn them on (`GALLERY_INDEX_URL`,
  `FONTS_REMOTE=on`). Seed fonts with `usertasks-admin fonts seed`.
- **Client IP:** the client address is the connection's own by default
  (`TRUSTED_PROXY_HOPS=0`). The installers and the setup wizard ask whether a reverse proxy
  sits in front.
- The Helm chart's `appVersion` follows the release, so the default image tag and the
  offline bundle name are correct.
- Instance admins can schedule deletion of workspaces and people (suspended first, with a
  grace period, then restorable or purged), and get per-workspace asset inventories.

### Upgrading from 0.4.x

Run `usertasks upgrade --to 1.0.0`, or re-run the one-line installer with `--upgrade`
(`-Upgrade` on Windows). It backs up first, applies the migrations, health-checks, and rolls
back by itself if the new version doesn't come up. A 0.4.x → 1.0.0 upgrade is an ordinary
upgrade, not a downgrade or a cross-major block. You can skip versions: migrations apply in
order.

**Database:** 26 new migrations since 0.4.7. All are additive: 0.4.7 code keeps working on
the new schema, so rolling the code back doesn't need them undone.

- `20270207100000_saved_workspace_themes`
- `20270208100000_out_of_office_delegations`
- `20270209120000_app_favorites`
- `20270210100000_workflow_runs_variables_index`
- `20270211100000_workflow_run_secrets`
- `20270212100000_report_favorites`
- `20270213100000_workspace_deletion`
- `20270214100000_invited_signup_no_personal_workspace`
- `20270215100000_task_files_storage_lockdown`
- `20270216100000_rls_member_tenant_resolution`
- `20270216100100_audit_log_writes_service_only`
- `20270216100200_data_tables_read_needs_data_view`
- `20270216100300_acting_tenant_for_user`
- `20270216100400_task_files_private_bucket`
- `20270216100500_notifications_member_tenants`
- `20270217100000_adopt_invited_signup`
- `20270217110000_cli_instance_admin_scope`
- `20270217120000_team_self_add_and_app_version_tenant`
- `20270218100000_api_key_sha256`
- `20270218110000_claim_jobs_tenant_cap`
- `20270218120000_workflow_list_facets`
- `20270219100000_personal_owner_role`
- `20270220100000_personal_builder_scope`
- `20270221090000_agent_insights`
- `20270222090000_default_theme_usertasks_site`
- `20270222110000_agent_eval_case_parameters`

**Configuration and environment:**

- `AUTH_MAGIC_LINK`: "Email me a sign-in link" is on by default when email can be delivered
  (built-in auth with a real `EMAIL_PROVIDER`; on Supabase Auth it is always on because
  Supabase sends the email). Set `AUTH_MAGIC_LINK=0` to hide it. On Supabase Auth, set it to
  `0` if your project has no SMTP configured.
- **Supabase Auth email templates:** the magic link must open the app's `/sign-in-link` page
  with a `token_hash`, and the signup confirmation link goes to `/auth/callback` with a
  `token_hash`. `supabase/config.toml` points at the templates in `supabase/templates/` for
  local and self-hosted Supabase. On a hosted Supabase project, paste **Confirm signup** and
  **Magic Link** (and optionally the others) into Auth → Email templates.
- `SSO_GOOGLE=1` is now needed to show "Sign in with Google". It was always shown before. If
  you use Google sign-in, set it.
- `TRUSTED_PROXY_HOPS`: the default is now `0`, which means the server is reached directly.
  `usertasks upgrade` adds it to existing installs that lack it: `1` when `APP_URL` is
  https, else `0`. Check the value. Behind a reverse proxy or load balancer it must be `1`
  (`2` behind a CDN plus a proxy), or every visitor shares the proxy's address for rate
  limits. For Helm and other platforms, set it yourself.
- `GALLERY_INDEX_URL` and `FONTS_REMOTE`: off by default when self-hosted. Set
  `GALLERY_INDEX_URL=https://usertasks.com/api/gallery/index` to keep community packages in
  Browse gallery, and `FONTS_REMOTE=on` to keep downloading Google Fonts.
- `CACHE_PROVIDER` now defaults to `postgres` (or `redis` when `CACHE_REDIS_URL` is set).
  Set `CACHE_PROVIDER=memory` only for a single process.
- New optional settings: `REQUEST_MAX_BODY_MB` (default 5), `TRUSTED_CLIENT_IP_HEADER`,
  `REFERENCE_READ_CACHE_MB` (default 48), and `AGENT_TOOLS_USER_CLIENT` (default off).
- Supabase Auth password rules (`supabase/config.toml`): a minimum of 10 characters, letters
  and digits, and secure password change. Apply the same settings on a hosted project.

**Behaviour changes:**

- **My tasks** includes tasks that wait for your acceptance. Team tasks and claimable tasks
  are under **Queued** (filter or Show: Queued), not in My tasks.
- My tasks shows the current workspace only. "All organizations" is gone from the workspace
  switcher.
- **New workspaces start on the UserTasks theme** (it was Onyx). Existing workspaces keep
  their theme.
- Existing passwords keep working. New passwords and password changes must meet the
  10-character policy, and a password change asks for the current password.
- Self sign-up accounts must confirm their email before signing in, unless
  `AUTH_REQUIRE_EMAIL_CONFIRMATION=false`.
- Reading data-table rows needs a data permission (`data.view` or a data write permission),
  including through the API. Table definitions stay visible.
- Workspace emails count against an outbound budget, and Send Email steps may only use the
  platform sender or a verified domain. Raise the instance limits if a workflow legitimately
  sends more.
- The Agent has no per-request step limit unless the workspace sets one.
- **Confidential files:** new data-table files, agent knowledge and workflow files go to the
  private bucket. Existing objects stay in `task-files` until you run
  `npx tsx scripts/copy-confidential-task-files.ts`. It does a dry run first; then use
  `--apply --copy --backfill`, and `--delete-source` once the copies are checked. Links to
  them already resolve.
- Extensions: every published extension accepts 1.0.0. If you built your own with a range
  that stops before 1.0 (for example `^0.4.0`), widen it to `>=0.4.0 <2.0.0`, or the app
  starts without that extension and **Settings → Extensions** says why.

## 0.4.7

See the [0.4.7 release](https://github.com/homepresso/User-Tasks/releases/tag/v0.4.7).
