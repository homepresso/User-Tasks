import { z } from 'zod'
import { defineEndpoint } from './registry'

/**
 * Verified email domains of the workspace (lib/services/workspace-domains):
 * claim a domain, publish the DNS TXT record, verify. A verified domain lets
 * the workspace's directory (SCIM, directory sync) add existing accounts of
 * that domain that belong to other workspaces without an invitation.
 */

const tags = ['Workspace']
const idParams = z.object({ id: z.string().describe('Domain id') })

const domain = z.object({
  id: z.string(),
  domain: z.string().describe('The email domain, lower case'),
  status: z.enum(['pending', 'verified']),
  verified_at: z.string().nullable(),
  last_checked_at: z.string().nullable(),
  last_error: z.string().nullable().describe('Why the last check did not verify (no record yet, wrong value, DNS failure)'),
  created_at: z.string(),
  record: z.object({ type: z.literal('TXT'), name: z.string(), value: z.string() }).describe('The DNS record to publish'),
})

export const listWorkspaceDomainsEndpoint = defineEndpoint({
  method: 'GET', path: '/workspace/domains', operationId: 'listWorkspaceDomains', tags,
  summary: 'List the workspace\'s email domains and their verification state',
  description: 'Each pending domain carries the TXT record to publish. A verified domain lets the workspace\'s directory (SCIM, directory sync) add existing accounts of that domain from other workspaces without an invitation.',
  permission: 'settings.view',
  response: z.object({ domains: z.array(domain) }),
  listKey: 'domains',
  cli: { resource: 'workspace-domains', verb: 'list' },
})

export const addWorkspaceDomainEndpoint = defineEndpoint({
  method: 'POST', path: '/workspace/domains', operationId: 'addWorkspaceDomain', tags,
  summary: 'Claim an email domain (verification pending until its TXT record is published)',
  description: 'Returns the TXT record to publish at _usertasks-verification.<domain>. Public mail domains (gmail.com, outlook.com, …) can\'t be claimed in the hosted sandbox. Audited.',
  permission: 'settings.edit', successStatus: 201,
  body: z.object({ domain: z.string().min(3).max(253).describe('e.g. acme.com') }),
  response: z.object({ domain }),
  cli: { resource: 'workspace-domains', verb: 'add', positional: ['domain'] },
})

export const verifyWorkspaceDomainEndpoint = defineEndpoint({
  method: 'POST', path: '/workspace/domains/{id}/verify', operationId: 'verifyWorkspaceDomain', tags,
  summary: 'Check the domain\'s TXT record now; verified when it carries this workspace\'s value',
  description: 'A domain is verified by at most one workspace (409 when another has it). When the record is missing or wrong the domain stays pending and last_error says why. Audited when verified.',
  permission: 'settings.edit', params: idParams,
  response: z.object({ domain }),
  cli: { resource: 'workspace-domains', verb: 'verify', positional: ['id'] },
})

export const removeWorkspaceDomainEndpoint = defineEndpoint({
  method: 'DELETE', path: '/workspace/domains/{id}', operationId: 'removeWorkspaceDomain', tags,
  summary: 'Remove a claimed or verified domain',
  description: 'Accounts already added stay; the directory sends invitations again for accounts of that domain from other workspaces. Audited.',
  permission: 'settings.edit', params: idParams,
  response: z.object({ removed: z.boolean(), id: z.string() }),
  cli: { resource: 'workspace-domains', verb: 'remove', positional: ['id'] },
})

export const workspaceDomainsEndpoints = [listWorkspaceDomainsEndpoint, addWorkspaceDomainEndpoint, verifyWorkspaceDomainEndpoint, removeWorkspaceDomainEndpoint]
