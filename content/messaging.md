# UserTasks messaging: source of truth

This file is the reference for every public page: positioning, pillars, the chosen hero, copy rules and the claims register. The page copy lives in `lib/site-copy/*.ts`, with one module per page. `__tests__/site-copy-rules.test.ts` checks those modules against the rules below.

Last reviewed: 2026-12-10 (site revamp, Phase 1).

## Positioning (internal, not site copy)

UserTasks is the open source business application platform for organisations that need full control over where their data and workflows run. Build forms, workflows and AI-assisted apps, then deploy them air-gapped, on-premises, in your own cloud or across several clouds.

UserTasks is self-hosted software. The hosted site at usertasks.com is **Try UserTasks**, a free sandbox for evaluating the product before you deploy it. It is not a product tier. Never call it "beta", "Cloud" or "our cloud".

## Four pillars

Every page is structured around these.

1. **Run it anywhere.** Air-gapped, on-premises, private cloud, multi-cloud. Docker and Kubernetes. The same product everywhere.
2. **Secure by design.** Data stays in your environment. No telemetry and no licence server. Your identity provider, your keys, your audit trail. AI is off by default.
3. **Open source.** Apache-2.0. Read the code, audit it, extend it. No lock-in.
4. **Agents on both sides.** One agent builds apps from a description; the same agent helps people get work done inside them. Bring your own model, including local models for offline sites.

## Hero (owner's choice: option B, security-led)

- Headline: The workflow platform you can run fully offline.
- Sub: Build business applications with forms, workflows and agents, then deploy them inside your own walls. Open source, self-hosted, and air-gap ready.
- Primary CTA: Try it online (`/try`). Secondary CTA: Deploy it yourself (`/install`). Tertiary text link: Talk to us about private deployment (`/contact`).
- Facts line, plain text with no pills: Apache-2.0 · Runs without internet · Docker and Kubernetes

Self-hosted installs default to no outbound calls (the gallery index and remote fonts stay off until an admin turns them on). Use this wording everywhere: **no outbound calls by default; integrations and AI providers call out only when you configure them.**

## Copy rules

- No em dashes or en dashes. Use full stops, commas or colons.
- Sentence case for headings, titles and buttons.
- The homepage has 9 sections: the plan's 8 plus "Replace what is retired. Build on what you keep." after Build business apps.
- Prefer specific nouns to adjectives. "Runs with no outbound network access" beats "enterprise-grade security".
- Banned: seamless, effortless, unlock, supercharge, revolutionise, game-changing, next-generation, cutting-edge, enterprise-grade, "the future of", "it's not X, it's Y".
- No made-up or unmeasurable numbers: no ∞, no "Unlimited", no "under 1 ms" without a benchmark link. No feature counts or package counts as badges.
- Never "beta" or "production-ready", in a badge or in text. Maturity is stated once, in plain words, in the homepage FAQ.
- No "UserTasks Cloud", "cloud edition", "our cloud" or "Start free". The hosted site is "Try UserTasks"; the action is "Try it online".
- Money in USD only, never NZD. The /enterprise page shows no prices (owner decision).
- Paid extensions (SharePoint, Infrastructure, Processing) and support: name them, give one line each and link to their pages. Nothing else. Their code is never in the public repository.
- Claim only what the claims register below supports. Anything uncertain gets a `TODO(confirm)` comment in the copy module and is listed at the end of this file.
- No per-page hacks: pages render this copy through shared components.

## Visual rules (for Phases 2 and 3)

- No pills, badges or eyebrow labels. No gradient headline text, glows, grain or glassmorphism. No icon-in-a-circle cards. No "Learn more" on every card. No stats strips. No infinite marquees.
- One neutral scale and one accent, used for calls to action and key highlights. Left-aligned sections, varied layouts. Real screenshots in one consistent frame. Tokens in one file.

## Claims register

Evidence comes from the Phase 0 audit (`sp-work/site-revamp/PHASE0-AUDIT.md`) and was re-checked for Phase 1.

| Claim used on the site | Status | Evidence |
|---|---|---|
| SAML 2.0 and OIDC sign-in, with IdP presets | Real | `lib/providers/auth/sso/saml.ts`, `sso/oidc.ts`, `sso/config.ts:39-55` |
| SSO, LDAP sign-in and SCIM use built-in auth, the standard self-hosted default | Real (stated once on /security) | `deploy/compose/standalone.env.example:40`; `docs/infrastructure-add-on.md` ("identity providers on built-in sign-in") |
| LDAP sign-in and LDAP sync | Real | `lib/directory-sync/ldap.ts`, `ldap-login.ts` |
| SCIM 2.0 for users and groups; directory sync from Entra ID, Okta and Google Workspace | Real | `app/scim/v2/[[...path]]/route.ts`, `lib/scim/handler.ts`, `lib/directory-sync/{entra,okta,google}.ts` |
| Custom roles, fine-grained permissions, per-object grants | Real | `lib/permissions.ts`, `app/api/v1/roles`, `lib/object-permission-types.ts` |
| Tenant isolation with PostgreSQL row-level security | Real | RLS across `supabase/migrations` |
| Audit trail of changes to apps, settings and permissions; regular users cannot edit or delete it | Real (soft wording only: never "full" or "complete") | `lib/audit-log.ts`; `supabase/migrations/20270130090000_audit_actor_integrity.sql` |
| Audit, workflow and API events stream to Splunk, Datadog, OpenTelemetry, syslog, webhooks and cloud log services | Real | `lib/log-export/formats/*`; event_stream triggers on `object_audit_log` and `permission_audit_log` (`20261024000000_event_stream.sql:515-612`) |
| No telemetry, no licence server, no automatic update check | Real | No analytics SDKs; `NEXT_TELEMETRY_DISABLED=1` in the Dockerfile; offline Ed25519 licences (`lib/licensing/service.ts`); upgrades are user-initiated |
| No outbound calls by default | Real (owner confirmed Dec 10: the default-off change passed the release gate) | Gallery index (`lib/gallery/remote-index.ts`) and remote fonts (`lib/fonts/serve.ts`) default to off on self-hosted installs |
| Signed offline bundle built with one command, verified before loading | Real | `scripts/bundle.ts`, `deploy/bundle/bundle.sh`, `docs/setup-air-gapped.md`. Do not claim a downloadable prebuilt bundle |
| Local models through Ollama and any OpenAI-compatible server | Real | `lib/assistants/types.ts` PROVIDER_PRESETS |
| AI off by default (self-hosted) | Real | `lib/agents/trial.ts:126-142`; no provider until an admin connects one |
| Agent asks before it acts; daily limits and cost caps; private addresses blocked unless allowed | Real | agent proposal cards; `lib/egress-policy.ts`; existing product copy |
| Release images signed with Sigstore cosign | Real | `.github/workflows/release-server.yml:117-128`; the v0.4.7 release run 46987883639 on homepresso/User-Tasks completed "Sign keyless (Sigstore)" successfully |
| SBOM and build provenance on release images; SPDX SBOMs in the offline bundle | Real | `.github/workflows/image.yml:131-133` (used by release-server); `scripts/bundle.ts` |
| Installer verifies an Ed25519-signed checksum file and pins the image digest | Real | `deploy/install/install.sh:333-359`; `scripts/release-bundle.ts:20-22` |
| Secrets encrypted with AES-256-GCM; external KMS (AWS KMS, Azure Key Vault, Google Cloud KMS, Vault Transit) with rotation | Real (KMS providers are free; the Infrastructure extension adds guided switches) | `lib/secret-crypto.ts`, `lib/providers/kms/`, `docs/infrastructure-add-on.md` |
| CSP, HSTS, frame protection, rate limits on sign-in and the API | Real | `lib/csp.ts`, `next.config.ts:19-25`, `lib/rate-limit.ts` |
| Helm chart with examples for EKS, AKS, GKE and on-premises | Real | `deploy/helm/usertasks/` |
| Terraform for AWS, Azure and Google Cloud; Bicep for Azure | Real | `deploy/{aws,azure,gcp}/terraform`, `deploy/azure/bicep` |
| Release checks install from scratch with Docker, on Kubernetes, on an isolated network and from the offline bundle | Real | `.github/workflows/release-gates.yml` (standalone, Helm on kind, on-prem isolated network, air-gapped bundle) |
| InfoPath (.xsn) and Nintex importers are free; SharePoint Server list triggers, embedded forms and the SharePoint Designer 2010 importer are the paid SharePoint extension | Real | `lib/seo/extensions.ts` (freeInCore, capabilities), `lib/seo-pages.ts` |
| Security contact: GitHub private vulnerability reporting (enabled) or support@usertasks.com; no response timeline stated | Real | `SECURITY.md` |
| Sandbox workspaces are never deleted automatically | Real | No purge, expiry or reset job in code; deletion only through the internal admin app |
| Apps: pages of KPIs, charts, data grids, Kanban boards and task lists; buttons that open forms and start workflows; a click on a record opens a page in a side panel; widgets read as the viewer, so an app never shares data the viewer could not already open | Real | `lib/apps/schema.ts` (WIDGET_CONFIG_SCHEMAS: kpi, chart, data_grid, kanban, task_list, actions), `lib/apps/spec.ts` (on_click open_page with mode panel_right), `lib/apps/governance.ts`; `/docs/tasks/apps` |
| Government regions, FedRAMP, SOC 2, ISO 27001, pen test results | **Do not claim** | Not supported or not public |
| Full, complete or tamper-proof audit log | **Do not claim** | Writes can be dropped; no sign-in events; DB owner can delete |
| Row-level permissions inside a data table | **Do not claim** | Grants are per object |

## Open TODO(confirm) items

None. Owner decisions (Dec 10): private reporting enabled; security contact support@usertasks.com, no response timeline; no governance section; GitHub star count hidden; extension pages keep their USD prices, /enterprise shows none.
