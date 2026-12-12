import type { McpToolServer } from '../server'
import { z } from 'zod'
import type { McpContext } from '../server'
import { mcpOk, mcpErr } from '../server'
import { fromMcpContext } from '@/lib/services/context'
import * as domains from '@/lib/services/workspace-domains'
import { messageOf } from './_util'

/*
 * Verified email domains of the workspace (lib/services/workspace-domains):
 * read with settings.view, changed with settings.edit (audited in the service).
 */

async function run(fn: () => Promise<unknown>) {
  try {
    return mcpOk(await fn())
  } catch (error) {
    return mcpErr(messageOf(error, 'Request failed'))
  }
}

export function registerWorkspaceDomainTools(server: McpToolServer, ctx: McpContext) {
  const svc = () => fromMcpContext(ctx)

  server.tool('workspace_domains_list', 'List the workspace\'s email domains: status (pending / verified), the DNS TXT record to publish for a pending one, and the last check\'s error. A verified domain lets the workspace\'s directory (SCIM, directory sync) add existing accounts of that domain from other workspaces without an invitation.', {},
    async () => run(async () => ({ domains: await domains.listWorkspaceDomains(svc()) })))

  server.tool('workspace_domains_add', 'Claim an email domain for the workspace (settings.edit): returns the TXT record to publish at _usertasks-verification.<domain>, then call workspace_domains_verify. Public mail domains can\'t be claimed in the hosted sandbox. Audited.', {
    domain: z.string().min(3).max(253).describe('e.g. acme.com'),
  }, async (args) => run(async () => ({ domain: await domains.addWorkspaceDomain(svc(), args) })))

  server.tool('workspace_domains_verify', 'Check a claimed domain\'s TXT record now (settings.edit): verified when it carries this workspace\'s value; otherwise it stays pending with last_error. A domain is verified by at most one workspace. Audited when verified.', {
    id: z.string().describe('Domain id from workspace_domains_list'),
  }, async (args) => run(async () => ({ domain: await domains.verifyWorkspaceDomain(svc(), args.id) })))

  server.tool('workspace_domains_remove', 'Remove a claimed or verified domain (settings.edit). Accounts already added stay. Audited.', {
    id: z.string().describe('Domain id from workspace_domains_list'),
  }, async (args) => run(async () => domains.removeWorkspaceDomain(svc(), args.id)))
}
