# Security policy

## Reporting a vulnerability

Please report security vulnerabilities privately, through GitHub's
[private vulnerability reporting](https://github.com/homepresso/User-Tasks/security/advisories/new) (the repository's
**Security** tab → **Report a vulnerability**), or email
<support@usertasks.com> with "Security" at the start of the subject. Do not report a suspected vulnerability in a
public issue, pull request, discussion or forum post.

Include as much of the following as you can:

- the affected component, route or file, and the version or commit;
- steps to reproduce, or a proof of concept;
- the impact you expect (for example, cross-tenant data access, privilege
  escalation, secret disclosure);
- whether the issue is already public.

We will acknowledge the report, keep you informed while we investigate and
fix it, and credit you in the release notes unless you prefer otherwise.
Please give us reasonable time to release a fix before disclosing details.

## Supported versions

UserTasks follows [semantic versioning](https://semver.org) from 1.0.0:

- **Patch releases** (1.0.x) contain fixes, including security fixes.
- **Minor releases** (1.x.0) add features without breaking existing APIs,
  configuration or data. Database migrations are additive, and upgrades never
  remove data.
- **Major releases** (2.0.0 and later) may contain breaking changes, which are
  listed with upgrade steps in [CHANGELOG.md](CHANGELOG.md).

| Version | Security fixes |
|---------|----------------|
| Latest 1.x release | Yes |
| Earlier 1.x releases | Upgrade to the latest 1.x (`usertasks upgrade`) |
| 0.x | No; upgrade to 1.x |

Security fixes are made on `main` and shipped in a new patch release.

## Scope

In scope: this repository's code, including the workflow engine, API, MCP
server, OAuth server, row-level-security policies and migrations.

Out of scope: vulnerabilities in third-party services (Supabase, Resend,
GitHub) and issues that require a deliberately insecure configuration, such
as enabling `ALLOW_PRIVATE_EGRESS` for untrusted users, or exposing the
service-role key. Escapes from the custom workflow action sandbox (QuickJS
WebAssembly, `lib/custom-actions/`) and capability checks that can be
bypassed — reaching a host, data table, file or secret an administrator did
not grant — are in scope.
