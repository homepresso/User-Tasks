/**
 * IAM: users, groups, roles, managed policies, access keys. Global service
 * (signed for us-east-1 / us-gov-west-1 / cn-north-1). Every change is
 * marked destructive: it changes who can do what in the account.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

import type { AwsActionContext, AwsActionSpec } from './types'
import { PAGE_INPUTS, bool, compact, int, jsonText, paginate, reqStr, str } from './helpers'
import { tagList } from '../query'
import { asArray } from '../xml'

const IAM = 'IAM'
const USER = { name: 'user_name', type: 'string' as const, required: true, description: 'IAM user name' }
const ROLE = { name: 'role_name', type: 'string' as const, required: true, description: 'IAM role name' }
const POLICY_ARN = { name: 'policy_arn', type: 'string' as const, required: true, description: 'Managed policy ARN, e.g. arn:aws:iam::aws:policy/ReadOnlyAccess' }
const PRINCIPAL_TYPE = { name: 'principal_type', type: 'string' as const, required: true, description: 'user, role or group' }
const PRINCIPAL_NAME = { name: 'principal_name', type: 'string' as const, required: true, description: 'User, role or group name' }

const iam = (ctx: AwsActionContext, action: string, params: Record<string, unknown>, idempotent = false) =>
  ctx.call({ service: 'iam', action, params: compact(params), idempotent })

function principal(v: Record<string, any>): { kind: 'User' | 'Role' | 'Group'; param: Record<string, string> } {
  const type = String(v.principal_type ?? '').trim().toLowerCase()
  const name = reqStr(v.principal_name, 'principal_name')
  if (type === 'user') return { kind: 'User', param: { UserName: name } }
  if (type === 'role') return { kind: 'Role', param: { RoleName: name } }
  if (type === 'group') return { kind: 'Group', param: { GroupName: name } }
  throw new Error('principal_type must be user, role or group')
}

/** IAM returns policy documents URL-encoded. */
function decodePolicy(doc: unknown): unknown {
  if (typeof doc !== 'string' || !doc) return doc
  try { return JSON.parse(decodeURIComponent(doc)) } catch { return doc }
}

function iamPage(items: (d: any) => any[]) {
  return { tokenIn: 'Marker', tokenOut: 'Marker', limitIn: 'MaxItems', maxLimit: 1000, items }
}

export const IAM_ACTIONS: AwsActionSpec[] = [
  {
    key: 'iam_list_users', name: 'IAM: List Users', group: IAM, risk: 'read', global: true, paginated: true,
    description: 'List IAM users (optionally under a path)', permissions: ['iam:ListUsers'],
    inputs: [{ name: 'path_prefix', type: 'string', required: false, description: 'Path prefix, e.g. /contractors/' }, ...PAGE_INPUTS],
    outputs: [{ name: 'users', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, iamPage((d) => asArray(d?.Users)), (extra) => ({ service: 'iam', action: 'ListUsers', idempotent: true, params: compact({ PathPrefix: str(v.path_prefix), ...extra }) }))
      return { users: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'iam_get_user', name: 'IAM: Get User', group: IAM, risk: 'read', global: true,
    description: 'An IAM user with its groups, attached policies and access keys', permissions: ['iam:GetUser', 'iam:ListGroupsForUser', 'iam:ListAttachedUserPolicies', 'iam:ListAccessKeys'],
    inputs: [USER],
    outputs: [{ name: 'user', type: 'object' }, { name: 'groups', type: 'array' }, { name: 'attached_policies', type: 'array' }, { name: 'access_keys', type: 'array' }],
    run: async (ctx, v) => {
      const UserName = reqStr(v.user_name, 'user_name')
      const [user, groups, policies, keys] = await Promise.all([
        iam(ctx, 'GetUser', { UserName }, true),
        iam(ctx, 'ListGroupsForUser', { UserName }, true),
        iam(ctx, 'ListAttachedUserPolicies', { UserName }, true),
        iam(ctx, 'ListAccessKeys', { UserName }, true),
      ])
      return { user: user.data?.User ?? {}, groups: asArray(groups.data?.Groups), attached_policies: asArray(policies.data?.AttachedPolicies), access_keys: asArray(keys.data?.AccessKeyMetadata) }
    },
  },
  {
    key: 'iam_create_user', name: 'IAM: Create User', group: IAM, risk: 'destructive', global: true,
    description: 'Create an IAM user (no console password or access key until you add one)', permissions: ['iam:CreateUser', 'iam:TagUser'],
    inputs: [USER, { name: 'path', type: 'string', required: false, description: 'Path, e.g. /contractors/' }, { name: 'tags', type: 'object', required: false, description: 'Tags' }],
    outputs: [{ name: 'user', type: 'object' }, { name: 'arn', type: 'string' }],
    run: async (ctx, v) => {
      const res = await iam(ctx, 'CreateUser', { UserName: reqStr(v.user_name, 'user_name'), Path: str(v.path), Tags: tagList(v.tags) })
      return { user: res.data?.User ?? {}, arn: res.data?.User?.Arn ?? '' }
    },
  },
  {
    key: 'iam_delete_user', name: 'IAM: Delete User', group: IAM, risk: 'destructive', global: true,
    description: 'Delete an IAM user (remove its keys, groups and policies first, or AWS refuses)', permissions: ['iam:DeleteUser'],
    inputs: [USER],
    outputs: [{ name: 'deleted', type: 'boolean' }],
    run: async (ctx, v) => {
      await iam(ctx, 'DeleteUser', { UserName: reqStr(v.user_name, 'user_name') })
      return { deleted: true }
    },
  },
  {
    key: 'iam_list_groups', name: 'IAM: List Groups', group: IAM, risk: 'read', global: true, paginated: true,
    description: 'List IAM groups (or the groups of one user)', permissions: ['iam:ListGroups', 'iam:ListGroupsForUser'],
    inputs: [{ ...USER, required: false, description: 'Only this user\'s groups' }, ...PAGE_INPUTS],
    outputs: [{ name: 'groups', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const user = str(v.user_name)
      const page = await paginate(ctx, v, iamPage((d) => asArray(d?.Groups)), (extra) => ({ service: 'iam', action: user ? 'ListGroupsForUser' : 'ListGroups', idempotent: true, params: compact({ UserName: user, ...extra }) }))
      return { groups: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  ...(['add', 'remove'] as const).map((verb): AwsActionSpec => ({
    key: verb === 'add' ? 'iam_add_user_to_group' : 'iam_remove_user_from_group',
    name: verb === 'add' ? 'IAM: Add User to Group' : 'IAM: Remove User from Group',
    group: IAM, risk: 'destructive', global: true,
    description: verb === 'add' ? 'Add a user to a group (grants the group\'s permissions)' : 'Remove a user from a group',
    permissions: [verb === 'add' ? 'iam:AddUserToGroup' : 'iam:RemoveUserFromGroup'],
    inputs: [USER, { name: 'group_name', type: 'string', required: true, description: 'Group name' }],
    outputs: [{ name: 'success', type: 'boolean' }],
    run: async (ctx, v) => {
      await iam(ctx, verb === 'add' ? 'AddUserToGroup' : 'RemoveUserFromGroup', { UserName: reqStr(v.user_name, 'user_name'), GroupName: reqStr(v.group_name, 'group_name') })
      return { success: true }
    },
  })),
  {
    key: 'iam_list_roles', name: 'IAM: List Roles', group: IAM, risk: 'read', global: true, paginated: true,
    description: 'List IAM roles (optionally under a path)', permissions: ['iam:ListRoles'],
    inputs: [{ name: 'path_prefix', type: 'string', required: false, description: 'Path prefix, e.g. /service-role/' }, ...PAGE_INPUTS],
    outputs: [{ name: 'roles', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, iamPage((d) => asArray(d?.Roles)), (extra) => ({ service: 'iam', action: 'ListRoles', idempotent: true, params: compact({ PathPrefix: str(v.path_prefix), ...extra }) }))
      return { roles: page.items.map((r: any) => ({ ...r, AssumeRolePolicyDocument: decodePolicy(r?.AssumeRolePolicyDocument) })), next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'iam_get_role', name: 'IAM: Get Role', group: IAM, risk: 'read', global: true,
    description: 'An IAM role with its trust policy and attached policies', permissions: ['iam:GetRole', 'iam:ListAttachedRolePolicies'],
    inputs: [ROLE],
    outputs: [{ name: 'role', type: 'object' }, { name: 'trust_policy', type: 'object' }, { name: 'attached_policies', type: 'array' }],
    run: async (ctx, v) => {
      const RoleName = reqStr(v.role_name, 'role_name')
      const [role, policies] = await Promise.all([iam(ctx, 'GetRole', { RoleName }, true), iam(ctx, 'ListAttachedRolePolicies', { RoleName }, true)])
      const r = role.data?.Role ?? {}
      return { role: r, trust_policy: decodePolicy(r.AssumeRolePolicyDocument) ?? {}, attached_policies: asArray(policies.data?.AttachedPolicies) }
    },
  },
  {
    key: 'iam_create_role', name: 'IAM: Create Role', group: IAM, risk: 'destructive', global: true,
    description: 'Create an IAM role with a trust policy (who may assume it)', permissions: ['iam:CreateRole', 'iam:TagRole'],
    inputs: [
      ROLE,
      { name: 'trust_policy', type: 'object', required: true, description: 'Assume-role policy document (JSON)' },
      { name: 'description', type: 'string', required: false, description: 'Description' },
      { name: 'max_session_duration', type: 'number', required: false, description: 'Maximum session length in seconds (3600–43200)' },
      { name: 'path', type: 'string', required: false, description: 'Path' },
      { name: 'tags', type: 'object', required: false, description: 'Tags' },
    ],
    outputs: [{ name: 'role', type: 'object' }, { name: 'arn', type: 'string' }],
    run: async (ctx, v) => {
      const res = await iam(ctx, 'CreateRole', {
        RoleName: reqStr(v.role_name, 'role_name'), AssumeRolePolicyDocument: jsonText(v.trust_policy, 'trust_policy'), Description: str(v.description),
        MaxSessionDuration: int(v.max_session_duration, 'max_session_duration'), Path: str(v.path), Tags: tagList(v.tags),
      })
      return { role: res.data?.Role ?? {}, arn: res.data?.Role?.Arn ?? '' }
    },
  },
  {
    key: 'iam_delete_role', name: 'IAM: Delete Role', group: IAM, risk: 'destructive', global: true,
    description: 'Delete an IAM role (detach its policies and remove it from instance profiles first)', permissions: ['iam:DeleteRole'],
    inputs: [ROLE],
    outputs: [{ name: 'deleted', type: 'boolean' }],
    run: async (ctx, v) => {
      await iam(ctx, 'DeleteRole', { RoleName: reqStr(v.role_name, 'role_name') })
      return { deleted: true }
    },
  },
  {
    key: 'iam_list_policies', name: 'IAM: List Managed Policies', group: IAM, risk: 'read', global: true, paginated: true,
    description: 'List managed policies (customer managed by default)', permissions: ['iam:ListPolicies'],
    inputs: [
      { name: 'scope', type: 'string', required: false, description: 'Local (yours), AWS (AWS managed) or All', defaultValue: 'Local' },
      { name: 'only_attached', type: 'boolean', required: false, description: 'Only policies attached to something', defaultValue: 'false' },
      ...PAGE_INPUTS,
    ],
    outputs: [{ name: 'policies', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const page = await paginate(ctx, v, iamPage((d) => asArray(d?.Policies)), (extra) => ({ service: 'iam', action: 'ListPolicies', idempotent: true, params: compact({ Scope: str(v.scope) ?? 'Local', OnlyAttached: bool(v.only_attached) || undefined, ...extra }) }))
      return { policies: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  {
    key: 'iam_create_policy', name: 'IAM: Create Managed Policy', group: IAM, risk: 'destructive', global: true,
    description: 'Create a customer managed policy from a policy document', permissions: ['iam:CreatePolicy'],
    inputs: [
      { name: 'policy_name', type: 'string', required: true, description: 'Policy name' },
      { name: 'policy_document', type: 'object', required: true, description: 'Policy document (JSON)' },
      { name: 'description', type: 'string', required: false, description: 'Description' },
      { name: 'path', type: 'string', required: false, description: 'Path' },
    ],
    outputs: [{ name: 'policy', type: 'object' }, { name: 'arn', type: 'string' }],
    run: async (ctx, v) => {
      const res = await iam(ctx, 'CreatePolicy', { PolicyName: reqStr(v.policy_name, 'policy_name'), PolicyDocument: jsonText(v.policy_document, 'policy_document'), Description: str(v.description), Path: str(v.path) })
      return { policy: res.data?.Policy ?? {}, arn: res.data?.Policy?.Arn ?? '' }
    },
  },
  {
    key: 'iam_list_attached_policies', name: 'IAM: List Attached Policies', group: IAM, risk: 'read', global: true, paginated: true,
    description: 'Managed policies attached to a user, role or group', permissions: ['iam:ListAttachedUserPolicies', 'iam:ListAttachedRolePolicies', 'iam:ListAttachedGroupPolicies'],
    inputs: [PRINCIPAL_TYPE, PRINCIPAL_NAME, ...PAGE_INPUTS],
    outputs: [{ name: 'attached_policies', type: 'array' }, { name: 'next_token', type: 'string' }, { name: 'truncated', type: 'boolean' }],
    run: async (ctx, v) => {
      const p = principal(v)
      const page = await paginate(ctx, v, iamPage((d) => asArray(d?.AttachedPolicies)), (extra) => ({ service: 'iam', action: `ListAttached${p.kind}Policies`, idempotent: true, params: { ...p.param, ...extra } }))
      return { attached_policies: page.items, next_token: page.next_token, truncated: page.truncated }
    },
  },
  ...(['attach', 'detach'] as const).map((verb): AwsActionSpec => ({
    key: `iam_${verb}_policy`,
    name: verb === 'attach' ? 'IAM: Attach Policy' : 'IAM: Detach Policy',
    group: IAM, risk: 'destructive', global: true,
    description: verb === 'attach' ? 'Attach a managed policy to a user, role or group (grants its permissions)' : 'Detach a managed policy from a user, role or group',
    permissions: verb === 'attach' ? ['iam:AttachUserPolicy', 'iam:AttachRolePolicy', 'iam:AttachGroupPolicy'] : ['iam:DetachUserPolicy', 'iam:DetachRolePolicy', 'iam:DetachGroupPolicy'],
    inputs: [PRINCIPAL_TYPE, PRINCIPAL_NAME, POLICY_ARN],
    outputs: [{ name: 'success', type: 'boolean' }],
    example: verb === 'attach' ? { principal_type: 'role', principal_name: 'auditor', policy_arn: 'arn:aws:iam::aws:policy/SecurityAudit' } : undefined,
    run: async (ctx, v) => {
      const p = principal(v)
      const action = `${verb === 'attach' ? 'Attach' : 'Detach'}${p.kind}Policy`
      await ctx.call({ service: 'iam', action, params: { ...p.param, PolicyArn: reqStr(v.policy_arn, 'policy_arn') }, iamAction: `iam:${action}` })
      return { success: true }
    },
  })),
  {
    key: 'iam_list_access_keys', name: 'IAM: List Access Keys', group: IAM, risk: 'read', global: true,
    description: 'Access keys of a user (ID, status, created) with when each was last used', permissions: ['iam:ListAccessKeys', 'iam:GetAccessKeyLastUsed'],
    inputs: [USER],
    outputs: [{ name: 'access_keys', type: 'array' }],
    run: async (ctx, v) => {
      const UserName = reqStr(v.user_name, 'user_name')
      const res = await iam(ctx, 'ListAccessKeys', { UserName }, true)
      const keys = asArray(res.data?.AccessKeyMetadata)
      const withUse = await Promise.all(keys.map(async (k: any) => {
        try {
          const used = await iam(ctx, 'GetAccessKeyLastUsed', { AccessKeyId: k.AccessKeyId }, true)
          return { ...k, LastUsed: used.data?.AccessKeyLastUsed ?? {} }
        } catch { return k }
      }))
      return { access_keys: withUse }
    },
  },
  {
    key: 'iam_create_access_key', name: 'IAM: Create Access Key', group: IAM, risk: 'destructive', global: true,
    description: 'Create an access key for a user. The secret is returned once, in secret_access_key (masked in logs and run history)',
    permissions: ['iam:CreateAccessKey'],
    secretOutputs: ['secret_access_key'],
    inputs: [USER],
    outputs: [{ name: 'access_key_id', type: 'string' }, { name: 'secret_access_key', type: 'string' }, { name: 'status', type: 'string' }, { name: 'create_date', type: 'string' }],
    run: async (ctx, v) => {
      const res = await iam(ctx, 'CreateAccessKey', { UserName: reqStr(v.user_name, 'user_name') })
      const k = res.data?.AccessKey ?? {}
      return { access_key_id: k.AccessKeyId ?? '', secret_access_key: k.SecretAccessKey ?? '', status: k.Status ?? '', create_date: k.CreateDate ?? '' }
    },
  },
  {
    key: 'iam_update_access_key', name: 'IAM: Enable or Disable Access Key', group: IAM, risk: 'destructive', global: true,
    description: 'Deactivate a compromised or unused access key (or reactivate it)', permissions: ['iam:UpdateAccessKey'],
    inputs: [
      USER,
      { name: 'access_key_id', type: 'string', required: true, description: 'Access key ID' },
      { name: 'status', type: 'string', required: true, description: 'Inactive or Active', defaultValue: 'Inactive' },
    ],
    outputs: [{ name: 'success', type: 'boolean' }, { name: 'status', type: 'string' }],
    run: async (ctx, v) => {
      const raw = String(v.status ?? 'Inactive').trim().toLowerCase()
      if (raw !== 'active' && raw !== 'inactive') throw new Error('status must be Active or Inactive')
      const status = raw === 'active' ? 'Active' : 'Inactive'
      await iam(ctx, 'UpdateAccessKey', { UserName: reqStr(v.user_name, 'user_name'), AccessKeyId: reqStr(v.access_key_id, 'access_key_id'), Status: status })
      return { success: true, status }
    },
  },
  {
    key: 'iam_delete_access_key', name: 'IAM: Delete Access Key', group: IAM, risk: 'destructive', global: true,
    description: 'Permanently delete an access key', permissions: ['iam:DeleteAccessKey'],
    inputs: [USER, { name: 'access_key_id', type: 'string', required: true, description: 'Access key ID' }],
    outputs: [{ name: 'deleted', type: 'boolean' }],
    run: async (ctx, v) => {
      await iam(ctx, 'DeleteAccessKey', { UserName: reqStr(v.user_name, 'user_name'), AccessKeyId: reqStr(v.access_key_id, 'access_key_id') })
      return { deleted: true }
    },
  },
]
