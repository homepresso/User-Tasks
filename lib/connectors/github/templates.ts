import type { ReferenceRisk, ReferenceTemplate } from '../registry'

/**
 * GitHub connector actions (reference templates). Each one is a real REST
 * method + path; lib/connectors/github/executor adds auth, pagination,
 * rate-limit handling and the multi-call conveniences (sealed secrets, file
 * sha lookup, branch start commit, create-or-update variables, download URLs).
 *
 * risk: 'read' lists/gets; 'write' creates or changes something recoverable;
 * 'destructive' deletes, changes access (collaborators, members, teams,
 * protection rules, webhooks), writes secrets or approves deployments.
 */

type Input = ReferenceTemplate['inputs'][number]
type Output = ReferenceTemplate['outputs'][number]

const path = (name: string, description: string, type = 'string'): Input => ({ name, type, required: true, description, location: 'path' })
const query = (name: string, description: string, type = 'string', defaultValue?: string): Input => ({ name, type, required: false, description, location: 'query', ...(defaultValue !== undefined ? { defaultValue } : {}) })
const body = (name: string, description: string, type = 'string', required = false): Input => ({ name, type, required, description, location: 'body' })
const required = (input: Input): Input => ({ ...input, required: true })

const OWNER = path('owner', 'Repository owner: a user or organization login (defaults to the connector\'s Default owner)')
const REPO = path('repo', 'Repository name, without the owner (defaults to the connector\'s Default repository)')
const ORG = path('org', 'Organization login (defaults to the connector\'s Default organization)')
const OR = [OWNER, REPO]

const PAGING: Input[] = [
  query('per_page', 'Results per page, 1-100 (default 30)', 'number', '30'),
  query('page', 'Page number to fetch (pass next_page from the previous call)', 'number'),
  query('all_pages', 'true: follow every page and return all items, up to max_items', 'boolean'),
  query('max_items', 'Most items returned with all_pages (default 1000, at most 5000)', 'number'),
]

const o = (name: string, type = 'string'): Output => ({ name, type })
const LIST: Output[] = [o('items', 'array'), o('count', 'number'), o('next_page', 'number'), o('has_more', 'boolean')]
const SEARCH: Output[] = [o('total_count', 'number'), o('incomplete_results', 'boolean'), ...LIST]
const OK: Output[] = [o('success', 'boolean')]
const REPO_OUT: Output[] = [o('id', 'number'), o('name'), o('full_name'), o('html_url'), o('private', 'boolean'), o('visibility'), o('default_branch'), o('archived', 'boolean'), o('owner', 'object')]
const ISSUE_OUT: Output[] = [o('id', 'number'), o('number', 'number'), o('title'), o('state'), o('html_url'), o('body'), o('user', 'object'), o('labels', 'array'), o('assignees', 'array'), o('milestone', 'object')]
const PR_OUT: Output[] = [o('id', 'number'), o('number', 'number'), o('title'), o('state'), o('html_url'), o('draft', 'boolean'), o('merged', 'boolean'), o('mergeable', 'boolean'), o('head', 'object'), o('base', 'object')]
const COMMENT_OUT: Output[] = [o('id', 'number'), o('body'), o('html_url'), o('user', 'object'), o('created_at')]
const RELEASE_OUT: Output[] = [o('id', 'number'), o('tag_name'), o('name'), o('html_url'), o('draft', 'boolean'), o('prerelease', 'boolean'), o('body'), o('created_at')]
const RUN_OUT: Output[] = [o('id', 'number'), o('name'), o('status'), o('conclusion'), o('html_url'), o('head_branch'), o('head_sha'), o('run_number', 'number'), o('event'), o('created_at')]
const HOOK_OUT: Output[] = [o('id', 'number'), o('active', 'boolean'), o('events', 'array'), o('config', 'object'), o('url')]
const TEAM_OUT: Output[] = [o('id', 'number'), o('slug'), o('name'), o('privacy'), o('html_url')]
const REF_OUT: Output[] = [o('ref'), o('object', 'object'), o('url')]
const FILE_WRITE_OUT: Output[] = [o('content', 'object'), o('commit', 'object')]
const DOWNLOAD_OUT: Output[] = [o('download_url'), o('expires_in_seconds', 'number')]
const VAR_OUT: Output[] = [o('name'), o('value'), o('created_at'), o('updated_at')]
const ALERT_OUT: Output[] = [o('number', 'number'), o('state'), o('html_url'), o('created_at')]

function t(
  key: string,
  name: string,
  description: string,
  method: string,
  pathTemplate: string,
  inputs: Input[],
  outputs: Output[],
  risk: ReferenceRisk,
  extra: { bodyTemplate?: string; headers?: Record<string, string> } = {},
): ReferenceTemplate {
  return { key, name, description, method, pathTemplate, inputs, outputs, risk, ...extra }
}

/** {"a":{{a}},"b":{{b}}}: unquoted placeholders (typed; empty optional members are dropped). */
function json(fields: Record<string, string>): string {
  return `{${Object.entries(fields).map(([k, v]) => `"${k}":{{${v}}}`).join(',')}}`
}

const R = '/repos/{{owner}}/{{repo}}'

/* ── Account and meta ── */
const META: ReferenceTemplate[] = [
  t('get_authenticated_user', 'Get Authenticated User', 'The user the personal access token belongs to (not available with GitHub App authentication).', 'GET', '/user', [], [o('login'), o('id', 'number'), o('name'), o('email'), o('html_url')], 'read'),
  t('get_rate_limit', 'Get Rate Limit', 'Current REST, GraphQL and search rate-limit usage for these credentials (does not count against the limit).', 'GET', '/rate_limit', [], [o('resources', 'object'), o('rate', 'object')], 'read'),
  t('get_user', 'Get User', 'Public profile of a GitHub user.', 'GET', '/users/{{username}}', [path('username', 'GitHub login')], [o('login'), o('id', 'number'), o('name'), o('company'), o('html_url'), o('type')], 'read'),
]

/* ── Repositories ── */
const REPOS: ReferenceTemplate[] = [
  t('list_org_repos', 'List Organization Repositories', 'Repositories of an organization.', 'GET', '/orgs/{{org}}/repos',
    [ORG, query('type', 'all, public, private, forks, sources or member'), query('sort', 'created, updated, pushed or full_name'), query('direction', 'asc or desc'), ...PAGING], LIST, 'read'),
  t('list_my_repos', 'List My Repositories', 'Repositories the token\'s user can access (personal access tokens).', 'GET', '/user/repos',
    [query('visibility', 'all, public or private'), query('affiliation', 'owner, collaborator, organization_member (comma-separated)'), query('sort', 'created, updated, pushed or full_name'), ...PAGING], LIST, 'read'),
  t('list_installation_repos', 'List Installation Repositories', 'Repositories the GitHub App installation can access (GitHub App authentication).', 'GET', '/installation/repositories', [...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('get_repo', 'Get Repository', 'Repository details: visibility, default branch, settings and the token\'s permissions on it.', 'GET', R, OR, [...REPO_OUT, o('permissions', 'object')], 'read'),
  t('create_org_repo', 'Create Organization Repository', 'Create a repository in an organization.', 'POST', '/orgs/{{org}}/repos',
    [ORG, body('name', 'Repository name', 'string', true), body('description', 'Description'), body('visibility', 'public, private or internal'), body('auto_init', 'Create an initial commit with a README', 'boolean'), body('gitignore_template', 'e.g. Node'), body('license_template', 'e.g. mit'), body('team_id', 'Team given access', 'number'), body('has_issues', 'Enable issues', 'boolean'), body('has_wiki', 'Enable the wiki', 'boolean'), body('delete_branch_on_merge', 'Delete head branches after merge', 'boolean')],
    REPO_OUT, 'write', { bodyTemplate: json({ name: 'name', description: 'description', visibility: 'visibility', auto_init: 'auto_init', gitignore_template: 'gitignore_template', license_template: 'license_template', team_id: 'team_id', has_issues: 'has_issues', has_wiki: 'has_wiki', delete_branch_on_merge: 'delete_branch_on_merge' }) }),
  t('create_user_repo', 'Create My Repository', 'Create a repository owned by the token\'s user.', 'POST', '/user/repos',
    [body('name', 'Repository name', 'string', true), body('description', 'Description'), body('private', 'Private repository', 'boolean'), body('auto_init', 'Create an initial commit with a README', 'boolean')],
    REPO_OUT, 'write', { bodyTemplate: json({ name: 'name', description: 'description', private: 'private', auto_init: 'auto_init' }) }),
  t('create_repo_from_template', 'Create Repository From Template', 'Create a repository from a template repository.', 'POST', '/repos/{{template_owner}}/{{template_repo}}/generate',
    [path('template_owner', 'Owner of the template repository'), path('template_repo', 'Template repository name'), body('owner', 'Owner of the new repository (user or organization)', 'string', true), body('name', 'New repository name', 'string', true), body('description', 'Description'), body('private', 'Private repository', 'boolean'), body('include_all_branches', 'Copy every branch, not just the default', 'boolean')],
    REPO_OUT, 'write', { bodyTemplate: json({ owner: 'owner', name: 'name', description: 'description', private: 'private', include_all_branches: 'include_all_branches' }) }),
  t('update_repo', 'Update Repository', 'Change repository settings (name, description, visibility, default branch, merge options, archived).', 'PATCH', R,
    [...OR, body('name', 'New name'), body('description', 'Description'), body('homepage', 'Homepage URL'), body('visibility', 'public, private or internal'), body('default_branch', 'Default branch'), body('has_issues', 'Enable issues', 'boolean'), body('has_projects', 'Enable projects', 'boolean'), body('has_wiki', 'Enable the wiki', 'boolean'), body('allow_squash_merge', 'Allow squash merging', 'boolean'), body('allow_merge_commit', 'Allow merge commits', 'boolean'), body('allow_rebase_merge', 'Allow rebase merging', 'boolean'), body('delete_branch_on_merge', 'Delete head branches after merge', 'boolean'), body('archived', 'true archives, false unarchives', 'boolean')],
    REPO_OUT, 'write', { bodyTemplate: json({ name: 'name', description: 'description', homepage: 'homepage', visibility: 'visibility', default_branch: 'default_branch', has_issues: 'has_issues', has_projects: 'has_projects', has_wiki: 'has_wiki', allow_squash_merge: 'allow_squash_merge', allow_merge_commit: 'allow_merge_commit', allow_rebase_merge: 'allow_rebase_merge', delete_branch_on_merge: 'delete_branch_on_merge', archived: 'archived' }) }),
  t('archive_repo', 'Archive Repository', 'Archive a repository (read-only; unarchive with Update Repository archived=false).', 'PATCH', R, OR, REPO_OUT, 'write', { bodyTemplate: '{"archived":true}' }),
  t('delete_repo', 'Delete Repository', 'Permanently delete a repository and everything in it. Needs the delete_repo / Administration permission.', 'DELETE', R, OR, OK, 'destructive'),
  t('transfer_repo', 'Transfer Repository', 'Transfer a repository to another user or organization (changes who owns and can access it).', 'POST', `${R}/transfer`,
    [...OR, body('new_owner', 'User or organization receiving the repository', 'string', true), body('new_name', 'New name after the transfer')], REPO_OUT, 'destructive', { bodyTemplate: json({ new_owner: 'new_owner', new_name: 'new_name' }) }),
  t('get_repo_topics', 'Get Repository Topics', 'The repository\'s topics.', 'GET', `${R}/topics`, OR, [o('names', 'array')], 'read'),
  t('replace_repo_topics', 'Replace Repository Topics', 'Replace all topics (lowercase, comma-separated or a JSON array).', 'PUT', `${R}/topics`, [...OR, body('names', 'Topics', 'array', true)], [o('names', 'array')], 'write', { bodyTemplate: json({ names: 'names' }) }),
  t('list_collaborators', 'List Collaborators', 'People with access to the repository, with their permissions.', 'GET', `${R}/collaborators`, [...OR, query('affiliation', 'outside, direct or all'), query('permission', 'pull, triage, push, maintain or admin'), ...PAGING], LIST, 'read'),
  t('add_collaborator', 'Add Collaborator', 'Invite a user to the repository or change their permission (grants access).', 'PUT', `${R}/collaborators/{{username}}`,
    [...OR, path('username', 'GitHub login'), body('permission', 'pull, triage, push, maintain, admin or a custom role name')], [o('id', 'number'), o('invitee', 'object'), o('permissions'), o('html_url'), o('success', 'boolean')], 'destructive', { bodyTemplate: json({ permission: 'permission' }) }),
  t('remove_collaborator', 'Remove Collaborator', 'Remove a user\'s access to the repository.', 'DELETE', `${R}/collaborators/{{username}}`, [...OR, path('username', 'GitHub login')], OK, 'destructive'),
  t('list_repo_teams', 'List Repository Teams', 'Teams with access to the repository.', 'GET', `${R}/teams`, [...OR, ...PAGING], LIST, 'read'),
  t('get_branch_protection', 'Get Branch Protection', 'Protection rules of a branch.', 'GET', `${R}/branches/{{branch}}/protection`, [...OR, path('branch', 'Branch name')],
    [o('required_status_checks', 'object'), o('enforce_admins', 'object'), o('required_pull_request_reviews', 'object'), o('restrictions', 'object')], 'read'),
  t('update_branch_protection', 'Update Branch Protection', 'Replace a branch\'s protection rules. protection is the whole JSON body GitHub expects: required_status_checks, enforce_admins, required_pull_request_reviews and restrictions (null to turn one off).', 'PUT', `${R}/branches/{{branch}}/protection`,
    [...OR, path('branch', 'Branch name'), body('protection', 'Protection JSON, e.g. {"required_status_checks":{"strict":true,"contexts":["ci"]},"enforce_admins":true,"required_pull_request_reviews":{"required_approving_review_count":1},"restrictions":null}', 'object', true)],
    [o('required_status_checks', 'object'), o('enforce_admins', 'object'), o('required_pull_request_reviews', 'object')], 'destructive', { bodyTemplate: '{{protection}}' }),
  t('delete_branch_protection', 'Delete Branch Protection', 'Remove every protection rule from a branch.', 'DELETE', `${R}/branches/{{branch}}/protection`, [...OR, path('branch', 'Branch name')], OK, 'destructive'),
  t('list_repo_rulesets', 'List Repository Rulesets', 'Rulesets that apply to the repository.', 'GET', `${R}/rulesets`, [...OR, query('includes_parents', 'Include organization rulesets', 'boolean'), ...PAGING], LIST, 'read'),
  t('get_repo_ruleset', 'Get Repository Ruleset', 'One ruleset with its rules and bypass list.', 'GET', `${R}/rulesets/{{ruleset_id}}`, [...OR, path('ruleset_id', 'Ruleset ID', 'number')], [o('id', 'number'), o('name'), o('enforcement'), o('target'), o('conditions', 'object'), o('rules', 'array'), o('bypass_actors', 'array')], 'read'),
  t('create_repo_ruleset', 'Create Repository Ruleset', 'Create a ruleset. ruleset is the JSON body: name, target, enforcement, conditions, rules, bypass_actors.', 'POST', `${R}/rulesets`,
    [...OR, body('ruleset', 'Ruleset JSON, e.g. {"name":"main","target":"branch","enforcement":"active","conditions":{"ref_name":{"include":["~DEFAULT_BRANCH"],"exclude":[]}},"rules":[{"type":"deletion"},{"type":"non_fast_forward"}]}', 'object', true)],
    [o('id', 'number'), o('name'), o('enforcement')], 'write', { bodyTemplate: '{{ruleset}}' }),
  t('update_repo_ruleset', 'Update Repository Ruleset', 'Change a ruleset (rules, enforcement, bypass list).', 'PUT', `${R}/rulesets/{{ruleset_id}}`,
    [...OR, path('ruleset_id', 'Ruleset ID', 'number'), body('ruleset', 'Fields to change (same shape as Create)', 'object', true)], [o('id', 'number'), o('name'), o('enforcement')], 'destructive', { bodyTemplate: '{{ruleset}}' }),
  t('delete_repo_ruleset', 'Delete Repository Ruleset', 'Delete a ruleset.', 'DELETE', `${R}/rulesets/{{ruleset_id}}`, [...OR, path('ruleset_id', 'Ruleset ID', 'number')], OK, 'destructive'),
  t('list_org_rulesets', 'List Organization Rulesets', 'Rulesets defined for the organization.', 'GET', '/orgs/{{org}}/rulesets', [ORG, ...PAGING], LIST, 'read'),
]

/* ── Branches, commits and statuses ── */
const BRANCHES: ReferenceTemplate[] = [
  t('list_branches', 'List Branches', 'Branches of a repository.', 'GET', `${R}/branches`, [...OR, query('protected', 'Only protected (true) or unprotected (false) branches', 'boolean'), ...PAGING], LIST, 'read'),
  t('get_branch', 'Get Branch', 'A branch with its head commit and protection summary.', 'GET', `${R}/branches/{{branch}}`, [...OR, path('branch', 'Branch name')], [o('name'), o('commit', 'object'), o('protected', 'boolean'), o('protection', 'object')], 'read'),
  t('create_branch', 'Create Branch', 'Create a branch from another branch, tag or commit (from_ref; default: the default branch) or an exact sha.', 'POST', `${R}/git/refs`,
    [...OR, { name: 'branch', type: 'string', required: true, description: 'New branch name', location: 'body' }, query('from_ref', 'Branch, tag or commit to start from (default: the repository\'s default branch)'), body('sha', 'Exact commit sha to start from (instead of from_ref)')],
    REF_OUT, 'write', { bodyTemplate: '{"ref":"refs/heads/{{branch}}","sha":{{sha}}}' }),
  t('delete_branch', 'Delete Branch', 'Delete a branch.', 'DELETE', `${R}/git/refs/heads/{{branch}}`, [...OR, path('branch', 'Branch name')], OK, 'destructive'),
  t('rename_branch', 'Rename Branch', 'Rename a branch (open pull requests and protection rules follow).', 'POST', `${R}/branches/{{branch}}/rename`, [...OR, path('branch', 'Current branch name'), body('new_name', 'New name', 'string', true)], [o('name'), o('commit', 'object')], 'write', { bodyTemplate: json({ new_name: 'new_name' }) }),
  t('merge_branch', 'Merge Branch', 'Merge head into base with a merge commit (204: already merged).', 'POST', `${R}/merges`,
    [...OR, body('base', 'Branch to merge into', 'string', true), body('head', 'Branch or sha to merge', 'string', true), body('commit_message', 'Commit message')], [o('sha'), o('html_url'), o('success', 'boolean')], 'write', { bodyTemplate: json({ base: 'base', head: 'head', commit_message: 'commit_message' }) }),
  t('list_commits', 'List Commits', 'Commits on a branch, optionally for one path, author or time range.', 'GET', `${R}/commits`,
    [...OR, query('sha', 'Branch, tag or sha to start from'), query('path', 'Only commits touching this path'), query('author', 'GitHub login or email'), query('since', 'ISO 8601 time'), query('until', 'ISO 8601 time'), ...PAGING], LIST, 'read'),
  t('get_commit', 'Get Commit', 'A commit with its files and stats.', 'GET', `${R}/commits/{{ref}}`, [...OR, path('ref', 'Commit sha, branch or tag')], [o('sha'), o('commit', 'object'), o('author', 'object'), o('files', 'array'), o('stats', 'object'), o('html_url')], 'read'),
  t('compare_commits', 'Compare Commits', 'Commits and files between two refs (base...head).', 'GET', `${R}/compare/{{base}}...{{head}}`, [...OR, path('base', 'Base branch, tag or sha'), path('head', 'Head branch, tag or sha')],
    [o('status'), o('ahead_by', 'number'), o('behind_by', 'number'), o('total_commits', 'number'), o('commits', 'array'), o('files', 'array'), o('html_url')], 'read'),
  t('get_combined_status', 'Get Combined Commit Status', 'Combined state of a ref\'s commit statuses (success, failure, pending).', 'GET', `${R}/commits/{{ref}}/status`, [...OR, path('ref', 'Commit sha, branch or tag')], [o('state'), o('statuses', 'array'), o('total_count', 'number'), o('sha')], 'read'),
  t('create_commit_status', 'Create Commit Status', 'Set a status on a commit (shown on pull requests; can gate merges).', 'POST', `${R}/statuses/{{sha}}`,
    [...OR, path('sha', 'Commit sha'), body('state', 'error, failure, pending or success', 'string', true), body('context', 'Status name, e.g. usertasks/approval'), body('description', 'Short description'), body('target_url', 'Link shown with the status')],
    [o('id', 'number'), o('state'), o('context'), o('created_at')], 'write', { bodyTemplate: json({ state: 'state', context: 'context', description: 'description', target_url: 'target_url' }) }),
  t('list_check_runs', 'List Check Runs For Ref', 'Check runs (CI results) for a commit, branch or tag.', 'GET', `${R}/commits/{{ref}}/check-runs`, [...OR, path('ref', 'Commit sha, branch or tag'), query('check_name', 'Only this check'), query('status', 'queued, in_progress or completed'), ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
]

/* ── File contents ── */
const CONTENTS: ReferenceTemplate[] = [
  t('get_file', 'Get File Contents', 'A file (decoded_content holds its text; binary files set is_binary) or a directory listing.', 'GET', `${R}/contents/{{path}}`,
    [...OR, path('path', 'File path in the repository, e.g. config/app.yaml'), query('ref', 'Branch, tag or sha (default: the default branch)')],
    [o('name'), o('path'), o('sha'), o('size', 'number'), o('type'), o('decoded_content'), o('is_binary', 'boolean'), o('html_url')], 'read'),
  t('create_or_update_file', 'Create Or Update File', 'Commit a file. Text is base64-encoded for you (content_encoding=base64 for bytes); an existing file\'s sha is looked up when omitted.', 'PUT', `${R}/contents/{{path}}`,
    [...OR, path('path', 'File path in the repository'), body('message', 'Commit message', 'string', true), body('content', 'New file content (text, or base64 with content_encoding=base64)', 'string', true), body('content_encoding', 'utf-8 (default) or base64'), body('branch', 'Branch (default: the default branch)'), body('sha', 'Blob sha of the file being replaced (looked up when empty)'), body('committer', 'Committer {"name","email"} (default: the token\'s identity)', 'object')],
    FILE_WRITE_OUT, 'write', { bodyTemplate: json({ message: 'message', content: 'content', content_encoding: 'content_encoding', branch: 'branch', sha: 'sha', committer: 'committer' }) }),
  t('delete_file', 'Delete File', 'Delete a file in a commit (its sha is looked up when omitted).', 'DELETE', `${R}/contents/{{path}}`,
    [...OR, path('path', 'File path in the repository'), body('message', 'Commit message', 'string', true), body('branch', 'Branch (default: the default branch)'), body('sha', 'Blob sha (looked up when empty)')],
    FILE_WRITE_OUT, 'destructive', { bodyTemplate: json({ message: 'message', branch: 'branch', sha: 'sha' }) }),
  t('get_archive_url', 'Get Repository Archive URL', 'A short-lived download URL for a zip of the repository at a ref.', 'GET', `${R}/zipball/{{ref}}`, [...OR, path('ref', 'Branch, tag or sha')], DOWNLOAD_OUT, 'read'),
]

/* ── Issues, comments, labels, assignees, milestones ── */
const ISSUES: ReferenceTemplate[] = [
  t('list_issues', 'List Issues', 'Issues (and pull requests) of a repository.', 'GET', `${R}/issues`,
    [...OR, query('state', 'open (default), closed or all'), query('labels', 'Comma-separated label names'), query('assignee', 'Login, none or *'), query('creator', 'Login'), query('milestone', 'Milestone number, none or *'), query('since', 'Updated at or after (ISO 8601)'), query('sort', 'created, updated or comments'), query('direction', 'asc or desc'), ...PAGING], LIST, 'read'),
  t('get_issue', 'Get Issue', 'One issue with its labels, assignees and milestone.', 'GET', `${R}/issues/{{issue_number}}`, [...OR, path('issue_number', 'Issue number', 'number')], ISSUE_OUT, 'read'),
  t('create_issue', 'Create Issue', 'Open an issue.', 'POST', `${R}/issues`,
    [...OR, body('title', 'Title', 'string', true), body('body', 'Body (Markdown)'), body('assignees', 'Logins (comma-separated or JSON array)', 'array'), body('labels', 'Label names (comma-separated or JSON array)', 'array'), body('milestone', 'Milestone number', 'number')],
    ISSUE_OUT, 'write', { bodyTemplate: json({ title: 'title', body: 'body', assignees: 'assignees', labels: 'labels', milestone: 'milestone' }) }),
  t('update_issue', 'Update Issue', 'Change an issue\'s title, body, state, labels, assignees or milestone.', 'PATCH', `${R}/issues/{{issue_number}}`,
    [...OR, path('issue_number', 'Issue number', 'number'), body('title', 'Title'), body('body', 'Body'), body('state', 'open or closed'), body('state_reason', 'completed, not_planned or reopened'), body('assignees', 'Replaces the assignees', 'array'), body('labels', 'Replaces the labels', 'array'), body('milestone', 'Milestone number', 'number')],
    ISSUE_OUT, 'write', { bodyTemplate: json({ title: 'title', body: 'body', state: 'state', state_reason: 'state_reason', assignees: 'assignees', labels: 'labels', milestone: 'milestone' }) }),
  t('close_issue', 'Close Issue', 'Close an issue.', 'PATCH', `${R}/issues/{{issue_number}}`, [...OR, path('issue_number', 'Issue number', 'number'), body('state_reason', 'completed (default) or not_planned')], ISSUE_OUT, 'write', { bodyTemplate: '{"state":"closed","state_reason":{{state_reason}}}' }),
  t('lock_issue', 'Lock Issue Conversation', 'Lock an issue or pull request conversation.', 'PUT', `${R}/issues/{{issue_number}}/lock`, [...OR, path('issue_number', 'Issue number', 'number'), body('lock_reason', 'off-topic, too heated, resolved or spam')], OK, 'write', { bodyTemplate: json({ lock_reason: 'lock_reason' }) }),
  t('list_issue_comments', 'List Issue Comments', 'Comments on an issue or pull request.', 'GET', `${R}/issues/{{issue_number}}/comments`, [...OR, path('issue_number', 'Issue or pull request number', 'number'), query('since', 'Updated at or after (ISO 8601)'), ...PAGING], LIST, 'read'),
  t('create_issue_comment', 'Create Issue Comment', 'Comment on an issue or pull request.', 'POST', `${R}/issues/{{issue_number}}/comments`, [...OR, path('issue_number', 'Issue or pull request number', 'number'), body('body', 'Comment (Markdown)', 'string', true)], COMMENT_OUT, 'write', { bodyTemplate: json({ body: 'body' }) }),
  t('update_issue_comment', 'Update Issue Comment', 'Edit a comment.', 'PATCH', `${R}/issues/comments/{{comment_id}}`, [...OR, path('comment_id', 'Comment ID', 'number'), body('body', 'New text', 'string', true)], COMMENT_OUT, 'write', { bodyTemplate: json({ body: 'body' }) }),
  t('delete_issue_comment', 'Delete Issue Comment', 'Delete a comment.', 'DELETE', `${R}/issues/comments/{{comment_id}}`, [...OR, path('comment_id', 'Comment ID', 'number')], OK, 'destructive'),
  t('add_labels', 'Add Labels', 'Add labels to an issue or pull request.', 'POST', `${R}/issues/{{issue_number}}/labels`, [...OR, path('issue_number', 'Issue or pull request number', 'number'), body('labels', 'Label names', 'array', true)], [o('items', 'array')], 'write', { bodyTemplate: json({ labels: 'labels' }) }),
  t('set_labels', 'Set Labels', 'Replace all labels of an issue or pull request.', 'PUT', `${R}/issues/{{issue_number}}/labels`, [...OR, path('issue_number', 'Issue or pull request number', 'number'), body('labels', 'Label names (empty array clears)', 'array', true)], [o('items', 'array')], 'write', { bodyTemplate: json({ labels: 'labels' }) }),
  t('remove_label', 'Remove Label', 'Remove one label from an issue or pull request.', 'DELETE', `${R}/issues/{{issue_number}}/labels/{{name}}`, [...OR, path('issue_number', 'Issue or pull request number', 'number'), path('name', 'Label name')], [o('items', 'array')], 'write'),
  t('list_labels', 'List Repository Labels', 'Labels defined in the repository.', 'GET', `${R}/labels`, [...OR, ...PAGING], LIST, 'read'),
  t('create_label', 'Create Label', 'Create a label.', 'POST', `${R}/labels`, [...OR, body('name', 'Label name', 'string', true), body('color', 'Hex color without #, e.g. d73a4a'), body('description', 'Description')], [o('id', 'number'), o('name'), o('color')], 'write', { bodyTemplate: json({ name: 'name', color: 'color', description: 'description' }) }),
  t('delete_label', 'Delete Label', 'Delete a label from the repository (and every issue).', 'DELETE', `${R}/labels/{{name}}`, [...OR, path('name', 'Label name')], OK, 'destructive'),
  t('add_assignees', 'Add Assignees', 'Assign people to an issue or pull request.', 'POST', `${R}/issues/{{issue_number}}/assignees`, [...OR, path('issue_number', 'Issue or pull request number', 'number'), body('assignees', 'Logins', 'array', true)], ISSUE_OUT, 'write', { bodyTemplate: json({ assignees: 'assignees' }) }),
  t('remove_assignees', 'Remove Assignees', 'Unassign people from an issue or pull request.', 'DELETE', `${R}/issues/{{issue_number}}/assignees`, [...OR, path('issue_number', 'Issue or pull request number', 'number'), body('assignees', 'Logins', 'array', true)], ISSUE_OUT, 'write', { bodyTemplate: json({ assignees: 'assignees' }) }),
  t('list_milestones', 'List Milestones', 'Milestones of a repository.', 'GET', `${R}/milestones`, [...OR, query('state', 'open (default), closed or all'), query('sort', 'due_on or completeness'), ...PAGING], LIST, 'read'),
  t('create_milestone', 'Create Milestone', 'Create a milestone.', 'POST', `${R}/milestones`, [...OR, body('title', 'Title', 'string', true), body('description', 'Description'), body('due_on', 'Due date (ISO 8601)'), body('state', 'open or closed')], [o('number', 'number'), o('title'), o('state'), o('html_url'), o('due_on')], 'write', { bodyTemplate: json({ title: 'title', description: 'description', due_on: 'due_on', state: 'state' }) }),
  t('update_milestone', 'Update Milestone', 'Change or close a milestone.', 'PATCH', `${R}/milestones/{{milestone_number}}`, [...OR, path('milestone_number', 'Milestone number', 'number'), body('title', 'Title'), body('description', 'Description'), body('due_on', 'Due date (ISO 8601)'), body('state', 'open or closed')], [o('number', 'number'), o('title'), o('state'), o('html_url')], 'write', { bodyTemplate: json({ title: 'title', description: 'description', due_on: 'due_on', state: 'state' }) }),
  t('delete_milestone', 'Delete Milestone', 'Delete a milestone.', 'DELETE', `${R}/milestones/{{milestone_number}}`, [...OR, path('milestone_number', 'Milestone number', 'number')], OK, 'destructive'),
]

/* ── Pull requests ── */
const PULLS: ReferenceTemplate[] = [
  t('list_pulls', 'List Pull Requests', 'Pull requests of a repository.', 'GET', `${R}/pulls`, [...OR, query('state', 'open (default), closed or all'), query('head', 'user:branch'), query('base', 'Base branch'), query('sort', 'created, updated, popularity or long-running'), query('direction', 'asc or desc'), ...PAGING], LIST, 'read'),
  t('get_pull', 'Get Pull Request', 'One pull request with its merge state.', 'GET', `${R}/pulls/{{pull_number}}`, [...OR, path('pull_number', 'Pull request number', 'number')], [...PR_OUT, o('mergeable_state'), o('additions', 'number'), o('deletions', 'number'), o('changed_files', 'number')], 'read'),
  t('get_pull_diff', 'Get Pull Request Diff', 'The pull request as a unified diff (text).', 'GET', `${R}/pulls/{{pull_number}}`, [...OR, path('pull_number', 'Pull request number', 'number')], [o('text')], 'read', { headers: { Accept: 'application/vnd.github.diff' } }),
  t('create_pull', 'Create Pull Request', 'Open a pull request from head into base.', 'POST', `${R}/pulls`,
    [...OR, body('title', 'Title', 'string', true), body('head', 'Branch with the changes (or user:branch for forks)', 'string', true), body('base', 'Branch to merge into', 'string', true), body('body', 'Description (Markdown)'), body('draft', 'Open as a draft', 'boolean'), body('maintainer_can_modify', 'Let maintainers push to the head branch', 'boolean')],
    PR_OUT, 'write', { bodyTemplate: json({ title: 'title', head: 'head', base: 'base', body: 'body', draft: 'draft', maintainer_can_modify: 'maintainer_can_modify' }) }),
  t('update_pull', 'Update Pull Request', 'Change title, body, base or state (close / reopen).', 'PATCH', `${R}/pulls/{{pull_number}}`, [...OR, path('pull_number', 'Pull request number', 'number'), body('title', 'Title'), body('body', 'Description'), body('state', 'open or closed'), body('base', 'New base branch')], PR_OUT, 'write', { bodyTemplate: json({ title: 'title', body: 'body', state: 'state', base: 'base' }) }),
  t('merge_pull', 'Merge Pull Request', 'Merge a pull request (merge, squash or rebase). Pass sha to merge only if the head has not moved.', 'PUT', `${R}/pulls/{{pull_number}}/merge`,
    [...OR, path('pull_number', 'Pull request number', 'number'), body('merge_method', 'merge (default), squash or rebase'), body('commit_title', 'Commit title'), body('commit_message', 'Commit message'), body('sha', 'Expected head sha')],
    [o('sha'), o('merged', 'boolean'), o('message')], 'write', { bodyTemplate: json({ merge_method: 'merge_method', commit_title: 'commit_title', commit_message: 'commit_message', sha: 'sha' }) }),
  t('update_pull_branch', 'Update Pull Request Branch', 'Merge the base branch into the pull request\'s head branch.', 'PUT', `${R}/pulls/{{pull_number}}/update-branch`, [...OR, path('pull_number', 'Pull request number', 'number'), body('expected_head_sha', 'Expected head sha')], [o('message'), o('url')], 'write', { bodyTemplate: json({ expected_head_sha: 'expected_head_sha' }) }),
  t('list_pull_files', 'List Pull Request Files', 'Files changed by a pull request, with patches.', 'GET', `${R}/pulls/{{pull_number}}/files`, [...OR, path('pull_number', 'Pull request number', 'number'), ...PAGING], LIST, 'read'),
  t('list_pull_commits', 'List Pull Request Commits', 'Commits in a pull request.', 'GET', `${R}/pulls/{{pull_number}}/commits`, [...OR, path('pull_number', 'Pull request number', 'number'), ...PAGING], LIST, 'read'),
  t('list_pull_reviews', 'List Pull Request Reviews', 'Reviews on a pull request (APPROVED, CHANGES_REQUESTED …).', 'GET', `${R}/pulls/{{pull_number}}/reviews`, [...OR, path('pull_number', 'Pull request number', 'number'), ...PAGING], LIST, 'read'),
  t('create_pull_review', 'Create Pull Request Review', 'Review a pull request: APPROVE, REQUEST_CHANGES or COMMENT (with optional line comments).', 'POST', `${R}/pulls/{{pull_number}}/reviews`,
    [...OR, path('pull_number', 'Pull request number', 'number'), body('event', 'APPROVE, REQUEST_CHANGES or COMMENT', 'string', true), body('body', 'Review text (required for REQUEST_CHANGES and COMMENT)'), body('commit_id', 'Commit reviewed (default: head)'), body('comments', 'Line comments [{"path","line","body"}]', 'array')],
    [o('id', 'number'), o('state'), o('html_url'), o('submitted_at')], 'write', { bodyTemplate: json({ event: 'event', body: 'body', commit_id: 'commit_id', comments: 'comments' }) }),
  t('request_reviewers', 'Request Reviewers', 'Ask people or teams to review a pull request.', 'POST', `${R}/pulls/{{pull_number}}/requested_reviewers`, [...OR, path('pull_number', 'Pull request number', 'number'), body('reviewers', 'Logins', 'array'), body('team_reviewers', 'Team slugs', 'array')], PR_OUT, 'write', { bodyTemplate: json({ reviewers: 'reviewers', team_reviewers: 'team_reviewers' }) }),
  t('remove_requested_reviewers', 'Remove Requested Reviewers', 'Withdraw review requests.', 'DELETE', `${R}/pulls/{{pull_number}}/requested_reviewers`, [...OR, path('pull_number', 'Pull request number', 'number'), body('reviewers', 'Logins', 'array', true), body('team_reviewers', 'Team slugs', 'array')], PR_OUT, 'write', { bodyTemplate: json({ reviewers: 'reviewers', team_reviewers: 'team_reviewers' }) }),
]

/* ── Releases and tags ── */
const RELEASES: ReferenceTemplate[] = [
  t('list_releases', 'List Releases', 'Releases of a repository, newest first.', 'GET', `${R}/releases`, [...OR, ...PAGING], LIST, 'read'),
  t('get_release', 'Get Release', 'One release with its assets.', 'GET', `${R}/releases/{{release_id}}`, [...OR, path('release_id', 'Release ID', 'number')], [...RELEASE_OUT, o('assets', 'array')], 'read'),
  t('get_latest_release', 'Get Latest Release', 'The latest published (non-draft, non-prerelease) release.', 'GET', `${R}/releases/latest`, OR, [...RELEASE_OUT, o('assets', 'array')], 'read'),
  t('get_release_by_tag', 'Get Release By Tag', 'The release for a tag.', 'GET', `${R}/releases/tags/{{tag}}`, [...OR, path('tag', 'Tag name')], [...RELEASE_OUT, o('assets', 'array')], 'read'),
  t('create_release', 'Create Release', 'Publish a release (creates the tag from target_commitish when it does not exist).', 'POST', `${R}/releases`,
    [...OR, body('tag_name', 'Tag, e.g. v1.4.0', 'string', true), body('target_commitish', 'Branch or sha for a new tag (default: the default branch)'), body('name', 'Release title'), body('body', 'Release notes (Markdown)'), body('draft', 'Save as a draft', 'boolean'), body('prerelease', 'Mark as a pre-release', 'boolean'), body('generate_release_notes', 'Let GitHub write the notes', 'boolean'), body('make_latest', 'true, false or legacy')],
    RELEASE_OUT, 'write', { bodyTemplate: json({ tag_name: 'tag_name', target_commitish: 'target_commitish', name: 'name', body: 'body', draft: 'draft', prerelease: 'prerelease', generate_release_notes: 'generate_release_notes', make_latest: 'make_latest' }) }),
  t('update_release', 'Update Release', 'Edit or publish a release.', 'PATCH', `${R}/releases/{{release_id}}`, [...OR, path('release_id', 'Release ID', 'number'), body('tag_name', 'Tag'), body('name', 'Title'), body('body', 'Notes'), body('draft', 'Draft (false publishes it)', 'boolean'), body('prerelease', 'Pre-release', 'boolean'), body('make_latest', 'true, false or legacy')], RELEASE_OUT, 'write', { bodyTemplate: json({ tag_name: 'tag_name', name: 'name', body: 'body', draft: 'draft', prerelease: 'prerelease', make_latest: 'make_latest' }) }),
  t('delete_release', 'Delete Release', 'Delete a release (the tag stays).', 'DELETE', `${R}/releases/{{release_id}}`, [...OR, path('release_id', 'Release ID', 'number')], OK, 'destructive'),
  t('generate_release_notes', 'Generate Release Notes', 'Release notes GitHub would write for a tag (nothing is created).', 'POST', `${R}/releases/generate-notes`, [...OR, body('tag_name', 'Tag of the release', 'string', true), body('previous_tag_name', 'Previous tag (default: the latest release)'), body('target_commitish', 'Branch or sha for a new tag')], [o('name'), o('body')], 'read', { bodyTemplate: json({ tag_name: 'tag_name', previous_tag_name: 'previous_tag_name', target_commitish: 'target_commitish' }) }),
  t('list_tags', 'List Tags', 'Tags of a repository.', 'GET', `${R}/tags`, [...OR, ...PAGING], LIST, 'read'),
  t('create_tag', 'Create Tag', 'Create a lightweight tag at a branch, tag or commit (from_ref; default: the default branch) or an exact sha.', 'POST', `${R}/git/refs`,
    [...OR, { name: 'tag', type: 'string', required: true, description: 'Tag name, e.g. v1.4.0', location: 'body' }, query('from_ref', 'Branch, tag or commit to tag (default: the default branch)'), body('sha', 'Exact commit sha (instead of from_ref)')],
    REF_OUT, 'write', { bodyTemplate: '{"ref":"refs/tags/{{tag}}","sha":{{sha}}}' }),
  t('delete_tag', 'Delete Tag', 'Delete a tag.', 'DELETE', `${R}/git/refs/tags/{{tag}}`, [...OR, path('tag', 'Tag name')], OK, 'destructive'),
]

/* ── Actions: workflows, runs, logs, secrets, variables ── */
const secretInputs = (extra: Input[] = []): Input[] => [body('secret_value', 'The secret value (sealed with GitHub\'s public key before it is sent; never stored or logged)', 'string', true), ...extra]
const ACTIONS: ReferenceTemplate[] = [
  t('list_workflows', 'List Workflows', 'GitHub Actions workflows of a repository.', 'GET', `${R}/actions/workflows`, [...OR, ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('get_workflow', 'Get Workflow', 'A workflow by ID or file name (e.g. deploy.yml).', 'GET', `${R}/actions/workflows/{{workflow_id}}`, [...OR, path('workflow_id', 'Workflow ID or file name')], [o('id', 'number'), o('name'), o('path'), o('state'), o('html_url')], 'read'),
  t('dispatch_workflow', 'Run Workflow (Dispatch)', 'Start a workflow that has a workflow_dispatch trigger.', 'POST', `${R}/actions/workflows/{{workflow_id}}/dispatches`,
    [...OR, path('workflow_id', 'Workflow ID or file name, e.g. deploy.yml'), body('ref', 'Branch or tag to run on', 'string', true), body('inputs', 'Workflow inputs as a JSON object, e.g. {"environment":"staging"}', 'object')],
    OK, 'write', { bodyTemplate: json({ ref: 'ref', inputs: 'inputs' }) }),
  t('enable_workflow', 'Enable Workflow', 'Enable a disabled workflow.', 'PUT', `${R}/actions/workflows/{{workflow_id}}/enable`, [...OR, path('workflow_id', 'Workflow ID or file name')], OK, 'write'),
  t('disable_workflow', 'Disable Workflow', 'Disable a workflow (it stops running).', 'PUT', `${R}/actions/workflows/{{workflow_id}}/disable`, [...OR, path('workflow_id', 'Workflow ID or file name')], OK, 'write'),
  t('list_workflow_runs', 'List Workflow Runs', 'Runs of all workflows in a repository, filtered by branch, actor, event or status.', 'GET', `${R}/actions/runs`,
    [...OR, query('branch', 'Branch'), query('actor', 'Login'), query('event', 'push, pull_request, workflow_dispatch …'), query('status', 'queued, in_progress, completed, success, failure …'), query('created', 'Date filter, e.g. >=2026-11-01'), query('head_sha', 'Commit sha'), ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('list_runs_for_workflow', 'List Runs For Workflow', 'Runs of one workflow.', 'GET', `${R}/actions/workflows/{{workflow_id}}/runs`, [...OR, path('workflow_id', 'Workflow ID or file name'), query('branch', 'Branch'), query('status', 'Status or conclusion'), query('event', 'Event'), ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('get_workflow_run', 'Get Workflow Run', 'A run with its status and conclusion.', 'GET', `${R}/actions/runs/{{run_id}}`, [...OR, path('run_id', 'Run ID', 'number')], RUN_OUT, 'read'),
  t('list_run_jobs', 'List Workflow Run Jobs', 'Jobs of a run with their steps.', 'GET', `${R}/actions/runs/{{run_id}}/jobs`, [...OR, path('run_id', 'Run ID', 'number'), query('filter', 'latest (default) or all'), ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('rerun_workflow_run', 'Re-run Workflow Run', 'Re-run every job of a run.', 'POST', `${R}/actions/runs/{{run_id}}/rerun`, [...OR, path('run_id', 'Run ID', 'number'), body('enable_debug_logging', 'Turn on debug logging', 'boolean')], OK, 'write', { bodyTemplate: json({ enable_debug_logging: 'enable_debug_logging' }) }),
  t('rerun_failed_jobs', 'Re-run Failed Jobs', 'Re-run only the failed jobs of a run.', 'POST', `${R}/actions/runs/{{run_id}}/rerun-failed-jobs`, [...OR, path('run_id', 'Run ID', 'number'), body('enable_debug_logging', 'Turn on debug logging', 'boolean')], OK, 'write', { bodyTemplate: json({ enable_debug_logging: 'enable_debug_logging' }) }),
  t('cancel_workflow_run', 'Cancel Workflow Run', 'Cancel a queued or running run.', 'POST', `${R}/actions/runs/{{run_id}}/cancel`, [...OR, path('run_id', 'Run ID', 'number')], OK, 'write'),
  t('delete_workflow_run', 'Delete Workflow Run', 'Delete a completed run and its logs.', 'DELETE', `${R}/actions/runs/{{run_id}}`, [...OR, path('run_id', 'Run ID', 'number')], OK, 'destructive'),
  t('get_run_logs_url', 'Get Workflow Run Logs URL', 'A short-lived URL to download the run\'s logs (zip).', 'GET', `${R}/actions/runs/{{run_id}}/logs`, [...OR, path('run_id', 'Run ID', 'number')], DOWNLOAD_OUT, 'read'),
  t('get_job_logs_url', 'Get Job Logs URL', 'A short-lived URL to download one job\'s log (text).', 'GET', `${R}/actions/jobs/{{job_id}}/logs`, [...OR, path('job_id', 'Job ID', 'number')], DOWNLOAD_OUT, 'read'),
  t('list_artifacts', 'List Artifacts', 'Build artifacts of a repository.', 'GET', `${R}/actions/artifacts`, [...OR, query('name', 'Artifact name'), ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('get_artifact_url', 'Get Artifact Download URL', 'A short-lived URL to download an artifact (zip).', 'GET', `${R}/actions/artifacts/{{artifact_id}}/zip`, [...OR, path('artifact_id', 'Artifact ID', 'number')], DOWNLOAD_OUT, 'read'),
  t('list_pending_deployments', 'List Pending Deployments', 'Environments a run is waiting on for approval.', 'GET', `${R}/actions/runs/{{run_id}}/pending_deployments`, [...OR, path('run_id', 'Run ID', 'number')], [o('items', 'array')], 'read'),
  t('review_pending_deployments', 'Approve Or Reject Deployment', 'Approve or reject a run\'s pending deployments to protected environments (the caller must be a required reviewer).', 'POST', `${R}/actions/runs/{{run_id}}/pending_deployments`,
    [...OR, path('run_id', 'Run ID', 'number'), body('environment_ids', 'Environment IDs (from List Pending Deployments)', 'array', true), body('state', 'approved or rejected', 'string', true), body('comment', 'Comment', 'string', true)],
    [o('items', 'array')], 'destructive', { bodyTemplate: json({ environment_ids: 'environment_ids', state: 'state', comment: 'comment' }) }),

  // Secrets (values are sealed; GitHub never returns them).
  t('list_repo_secrets', 'List Repository Secrets', 'Names and dates of a repository\'s Actions secrets (never the values).', 'GET', `${R}/actions/secrets`, [...OR, ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('set_repo_secret', 'Set Repository Secret', 'Create or update a repository Actions secret.', 'PUT', `${R}/actions/secrets/{{secret_name}}`, [...OR, path('secret_name', 'Secret name, e.g. DEPLOY_TOKEN'), ...secretInputs()], OK, 'destructive', { bodyTemplate: json({ secret_value: 'secret_value' }) }),
  t('delete_repo_secret', 'Delete Repository Secret', 'Delete a repository Actions secret.', 'DELETE', `${R}/actions/secrets/{{secret_name}}`, [...OR, path('secret_name', 'Secret name')], OK, 'destructive'),
  t('list_org_secrets', 'List Organization Secrets', 'Organization Actions secrets (names, visibility; never the values).', 'GET', '/orgs/{{org}}/actions/secrets', [ORG, ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('set_org_secret', 'Set Organization Secret', 'Create or update an organization Actions secret.', 'PUT', '/orgs/{{org}}/actions/secrets/{{secret_name}}',
    [ORG, path('secret_name', 'Secret name'), ...secretInputs([body('visibility', 'all, private or selected', 'string', true), body('selected_repository_ids', 'Repository IDs when visibility is selected', 'array')])],
    OK, 'destructive', { bodyTemplate: json({ secret_value: 'secret_value', visibility: 'visibility', selected_repository_ids: 'selected_repository_ids' }) }),
  t('delete_org_secret', 'Delete Organization Secret', 'Delete an organization Actions secret.', 'DELETE', '/orgs/{{org}}/actions/secrets/{{secret_name}}', [ORG, path('secret_name', 'Secret name')], OK, 'destructive'),
  t('list_environment_secrets', 'List Environment Secrets', 'Secrets of a deployment environment (names only).', 'GET', `${R}/environments/{{environment_name}}/secrets`, [...OR, path('environment_name', 'Environment name'), ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('set_environment_secret', 'Set Environment Secret', 'Create or update a deployment environment secret.', 'PUT', `${R}/environments/{{environment_name}}/secrets/{{secret_name}}`, [...OR, path('environment_name', 'Environment name'), path('secret_name', 'Secret name'), ...secretInputs()], OK, 'destructive', { bodyTemplate: json({ secret_value: 'secret_value' }) }),
  t('delete_environment_secret', 'Delete Environment Secret', 'Delete a deployment environment secret.', 'DELETE', `${R}/environments/{{environment_name}}/secrets/{{secret_name}}`, [...OR, path('environment_name', 'Environment name'), path('secret_name', 'Secret name')], OK, 'destructive'),
  t('set_dependabot_secret', 'Set Dependabot Secret', 'Create or update a repository Dependabot secret.', 'PUT', `${R}/dependabot/secrets/{{secret_name}}`, [...OR, path('secret_name', 'Secret name'), ...secretInputs()], OK, 'destructive', { bodyTemplate: json({ secret_value: 'secret_value' }) }),

  // Variables (plain configuration values).
  t('list_repo_variables', 'List Repository Variables', 'Actions variables of a repository, with values.', 'GET', `${R}/actions/variables`, [...OR, ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('set_repo_variable', 'Set Repository Variable', 'Create or update a repository Actions variable.', 'PATCH', `${R}/actions/variables/{{variable_name}}`, [...OR, path('variable_name', 'Variable name'), body('value', 'Value', 'string', true)], [o('success', 'boolean'), o('created', 'boolean')], 'write', { bodyTemplate: json({ value: 'value' }) }),
  t('delete_repo_variable', 'Delete Repository Variable', 'Delete a repository Actions variable.', 'DELETE', `${R}/actions/variables/{{variable_name}}`, [...OR, path('variable_name', 'Variable name')], OK, 'destructive'),
  t('list_org_variables', 'List Organization Variables', 'Actions variables of an organization.', 'GET', '/orgs/{{org}}/actions/variables', [ORG, ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('set_org_variable', 'Set Organization Variable', 'Create or update an organization Actions variable.', 'PATCH', '/orgs/{{org}}/actions/variables/{{variable_name}}',
    [ORG, path('variable_name', 'Variable name'), body('value', 'Value', 'string', true), body('visibility', 'all, private or selected (needed when creating)'), body('selected_repository_ids', 'Repository IDs when visibility is selected', 'array')],
    [o('success', 'boolean'), o('created', 'boolean')], 'write', { bodyTemplate: json({ value: 'value', visibility: 'visibility', selected_repository_ids: 'selected_repository_ids' }) }),
  t('delete_org_variable', 'Delete Organization Variable', 'Delete an organization Actions variable.', 'DELETE', '/orgs/{{org}}/actions/variables/{{variable_name}}', [ORG, path('variable_name', 'Variable name')], OK, 'destructive'),
  t('list_environment_variables', 'List Environment Variables', 'Variables of a deployment environment.', 'GET', `${R}/environments/{{environment_name}}/variables`, [...OR, path('environment_name', 'Environment name'), ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('set_environment_variable', 'Set Environment Variable', 'Create or update a deployment environment variable.', 'PATCH', `${R}/environments/{{environment_name}}/variables/{{variable_name}}`, [...OR, path('environment_name', 'Environment name'), path('variable_name', 'Variable name'), body('value', 'Value', 'string', true)], [o('success', 'boolean'), o('created', 'boolean')], 'write', { bodyTemplate: json({ value: 'value' }) }),
  t('delete_environment_variable', 'Delete Environment Variable', 'Delete a deployment environment variable.', 'DELETE', `${R}/environments/{{environment_name}}/variables/{{variable_name}}`, [...OR, path('environment_name', 'Environment name'), path('variable_name', 'Variable name')], OK, 'destructive'),
  t('get_repo_variable', 'Get Repository Variable', 'One repository Actions variable.', 'GET', `${R}/actions/variables/{{variable_name}}`, [...OR, path('variable_name', 'Variable name')], VAR_OUT, 'read'),
]

/* ── Environments and deployments ── */
const DEPLOYMENTS: ReferenceTemplate[] = [
  t('list_environments', 'List Environments', 'Deployment environments of a repository with their protection rules.', 'GET', `${R}/environments`, [...OR, ...PAGING], [o('total_count', 'number'), ...LIST], 'read'),
  t('get_environment', 'Get Environment', 'One environment with its protection rules and reviewers.', 'GET', `${R}/environments/{{environment_name}}`, [...OR, path('environment_name', 'Environment name')], [o('id', 'number'), o('name'), o('protection_rules', 'array'), o('deployment_branch_policy', 'object'), o('html_url')], 'read'),
  t('create_or_update_environment', 'Create Or Update Environment', 'Create an environment or change its protection rules (wait timer, required reviewers, branch policy).', 'PUT', `${R}/environments/{{environment_name}}`,
    [...OR, path('environment_name', 'Environment name'), body('wait_timer', 'Minutes to wait before deploying (0-43200)', 'number'), body('prevent_self_review', 'Block the person who triggered it from approving', 'boolean'), body('reviewers', 'Required reviewers [{"type":"User"|"Team","id":123}]', 'array'), body('deployment_branch_policy', '{"protected_branches":true,"custom_branch_policies":false} or null', 'object')],
    [o('id', 'number'), o('name'), o('protection_rules', 'array')], 'destructive', { bodyTemplate: json({ wait_timer: 'wait_timer', prevent_self_review: 'prevent_self_review', reviewers: 'reviewers', deployment_branch_policy: 'deployment_branch_policy' }) }),
  t('delete_environment', 'Delete Environment', 'Delete an environment with its secrets and protection rules.', 'DELETE', `${R}/environments/{{environment_name}}`, [...OR, path('environment_name', 'Environment name')], OK, 'destructive'),
  t('list_deployments', 'List Deployments', 'Deployments of a repository.', 'GET', `${R}/deployments`, [...OR, query('environment', 'Environment name'), query('ref', 'Ref'), query('sha', 'Commit sha'), query('task', 'Task, e.g. deploy'), ...PAGING], LIST, 'read'),
  t('create_deployment', 'Create Deployment', 'Record a deployment of a ref to an environment (your deploy tooling picks it up through webhooks).', 'POST', `${R}/deployments`,
    [...OR, body('ref', 'Branch, tag or sha', 'string', true), body('environment', 'Environment name (default production)'), body('description', 'Description'), body('task', 'Task (default deploy)'), body('auto_merge', 'Merge the default branch into ref first (default true)', 'boolean'), body('required_contexts', 'Status checks that must pass (empty array skips)', 'array'), body('payload', 'Extra JSON for the deployer', 'object')],
    [o('id', 'number'), o('sha'), o('ref'), o('environment'), o('created_at')], 'write', { bodyTemplate: json({ ref: 'ref', environment: 'environment', description: 'description', task: 'task', auto_merge: 'auto_merge', required_contexts: 'required_contexts', payload: 'payload' }) }),
  t('create_deployment_status', 'Create Deployment Status', 'Report a deployment\'s progress: in_progress, success, failure, error, inactive, queued or pending.', 'POST', `${R}/deployments/{{deployment_id}}/statuses`,
    [...OR, path('deployment_id', 'Deployment ID', 'number'), body('state', 'Deployment state', 'string', true), body('description', 'Description'), body('environment_url', 'URL of the deployed app'), body('log_url', 'Link to the deployment log'), body('auto_inactive', 'Mark older deployments inactive (default true)', 'boolean')],
    [o('id', 'number'), o('state'), o('created_at')], 'write', { bodyTemplate: json({ state: 'state', description: 'description', environment_url: 'environment_url', log_url: 'log_url', auto_inactive: 'auto_inactive' }) }),
  t('list_deployment_statuses', 'List Deployment Statuses', 'Status history of a deployment.', 'GET', `${R}/deployments/{{deployment_id}}/statuses`, [...OR, path('deployment_id', 'Deployment ID', 'number'), ...PAGING], LIST, 'read'),
]

/* ── Organizations, members, invitations, teams ── */
const T = '/orgs/{{org}}/teams/{{team_slug}}'
const TEAM_SLUG = path('team_slug', 'Team slug (the URL name, e.g. platform-team)')
const ORGS: ReferenceTemplate[] = [
  t('get_org', 'Get Organization', 'Organization profile and settings.', 'GET', '/orgs/{{org}}', [ORG], [o('login'), o('id', 'number'), o('name'), o('plan', 'object'), o('html_url'), o('two_factor_requirement_enabled', 'boolean')], 'read'),
  t('list_org_members', 'List Organization Members', 'Members of an organization.', 'GET', '/orgs/{{org}}/members', [ORG, query('role', 'all, admin or member'), query('filter', '2fa_disabled or all'), ...PAGING], LIST, 'read'),
  t('get_org_membership', 'Get Organization Membership', 'A user\'s membership state and role in the organization.', 'GET', '/orgs/{{org}}/memberships/{{username}}', [ORG, path('username', 'GitHub login')], [o('state'), o('role'), o('user', 'object')], 'read'),
  t('set_org_membership', 'Add Or Update Organization Member', 'Invite a user to the organization or change their role (member or admin).', 'PUT', '/orgs/{{org}}/memberships/{{username}}', [ORG, path('username', 'GitHub login'), body('role', 'member (default) or admin')], [o('state'), o('role'), o('user', 'object')], 'destructive', { bodyTemplate: json({ role: 'role' }) }),
  t('remove_org_member', 'Remove Organization Member', 'Remove a user from the organization (and its teams and repositories).', 'DELETE', '/orgs/{{org}}/memberships/{{username}}', [ORG, path('username', 'GitHub login')], OK, 'destructive'),
  t('list_org_invitations', 'List Pending Invitations', 'Pending organization invitations.', 'GET', '/orgs/{{org}}/invitations', [ORG, ...PAGING], LIST, 'read'),
  t('create_org_invitation', 'Invite To Organization', 'Invite someone by GitHub user ID or email.', 'POST', '/orgs/{{org}}/invitations',
    [ORG, body('invitee_id', 'GitHub user ID (or use email)', 'number'), body('email', 'Email address (or use invitee_id)'), body('role', 'direct_member (default), admin, billing_manager or reinstate'), body('team_ids', 'Team IDs to add them to', 'array')],
    [o('id', 'number'), o('login'), o('email'), o('role'), o('created_at')], 'destructive', { bodyTemplate: json({ invitee_id: 'invitee_id', email: 'email', role: 'role', team_ids: 'team_ids' }) }),
  t('cancel_org_invitation', 'Cancel Invitation', 'Cancel a pending organization invitation.', 'DELETE', '/orgs/{{org}}/invitations/{{invitation_id}}', [ORG, path('invitation_id', 'Invitation ID', 'number')], OK, 'destructive'),
  t('list_teams', 'List Teams', 'Teams of an organization.', 'GET', '/orgs/{{org}}/teams', [ORG, ...PAGING], LIST, 'read'),
  t('get_team', 'Get Team', 'One team with its parent and counts.', 'GET', T, [ORG, TEAM_SLUG], [...TEAM_OUT, o('members_count', 'number'), o('repos_count', 'number'), o('parent', 'object')], 'read'),
  t('create_team', 'Create Team', 'Create a team (optionally with maintainers and repositories, which gives them access).', 'POST', '/orgs/{{org}}/teams',
    [ORG, body('name', 'Team name', 'string', true), body('description', 'Description'), body('privacy', 'secret or closed'), body('notification_setting', 'notifications_enabled or notifications_disabled'), body('parent_team_id', 'Parent team ID', 'number'), body('maintainers', 'Logins of maintainers', 'array'), body('repo_names', 'Repositories (owner/name) to add', 'array')],
    TEAM_OUT, 'destructive', { bodyTemplate: json({ name: 'name', description: 'description', privacy: 'privacy', notification_setting: 'notification_setting', parent_team_id: 'parent_team_id', maintainers: 'maintainers', repo_names: 'repo_names' }) }),
  t('update_team', 'Update Team', 'Change a team\'s name, description, privacy or parent.', 'PATCH', T, [ORG, TEAM_SLUG, body('name', 'Name'), body('description', 'Description'), body('privacy', 'secret or closed'), body('parent_team_id', 'Parent team ID', 'number')], TEAM_OUT, 'write', { bodyTemplate: json({ name: 'name', description: 'description', privacy: 'privacy', parent_team_id: 'parent_team_id' }) }),
  t('delete_team', 'Delete Team', 'Delete a team and its child teams.', 'DELETE', T, [ORG, TEAM_SLUG], OK, 'destructive'),
  t('list_team_members', 'List Team Members', 'Members of a team.', 'GET', `${T}/members`, [ORG, TEAM_SLUG, query('role', 'member, maintainer or all'), ...PAGING], LIST, 'read'),
  t('set_team_membership', 'Add Or Update Team Member', 'Add a user to a team or change their team role.', 'PUT', `${T}/memberships/{{username}}`, [ORG, TEAM_SLUG, path('username', 'GitHub login'), body('role', 'member (default) or maintainer')], [o('state'), o('role')], 'destructive', { bodyTemplate: json({ role: 'role' }) }),
  t('remove_team_membership', 'Remove Team Member', 'Remove a user from a team.', 'DELETE', `${T}/memberships/{{username}}`, [ORG, TEAM_SLUG, path('username', 'GitHub login')], OK, 'destructive'),
  t('list_team_repos', 'List Team Repositories', 'Repositories a team can access.', 'GET', `${T}/repos`, [ORG, TEAM_SLUG, ...PAGING], LIST, 'read'),
  t('set_team_repo_permission', 'Add Or Update Team Repository', 'Give a team access to a repository, or change the permission.', 'PUT', `${T}/repos/{{owner}}/{{repo}}`, [ORG, TEAM_SLUG, OWNER, REPO, body('permission', 'pull, triage, push, maintain, admin or a custom role')], OK, 'destructive', { bodyTemplate: json({ permission: 'permission' }) }),
  t('remove_team_repo', 'Remove Team Repository', 'Remove a team\'s access to a repository.', 'DELETE', `${T}/repos/{{owner}}/{{repo}}`, [ORG, TEAM_SLUG, OWNER, REPO], OK, 'destructive'),
]

/* ── Webhooks ── */
const hookBody = '{"name":"web","active":{{active}},"events":{{events}},"config":{"url":{{url}},"content_type":{{content_type}},"secret":{{webhook_secret}},"insecure_ssl":{{insecure_ssl}}}}'
const hookInputs = (requiredUrl: boolean): Input[] => [
  body('url', 'Payload URL', 'string', requiredUrl), body('events', 'Events, e.g. push,pull_request (default push)', 'array'), body('active', 'Deliver events (default true)', 'boolean'),
  body('content_type', 'json (default) or form'), body('webhook_secret', 'Secret GitHub signs deliveries with (X-Hub-Signature-256)'), body('insecure_ssl', '"0" verifies TLS (default), "1" does not'),
]
const WEBHOOKS: ReferenceTemplate[] = [
  t('list_repo_webhooks', 'List Repository Webhooks', 'Webhooks of a repository.', 'GET', `${R}/hooks`, [...OR, ...PAGING], LIST, 'read'),
  t('get_repo_webhook', 'Get Repository Webhook', 'One repository webhook.', 'GET', `${R}/hooks/{{hook_id}}`, [...OR, path('hook_id', 'Webhook ID', 'number')], HOOK_OUT, 'read'),
  t('create_repo_webhook', 'Create Repository Webhook', 'Send repository events to a URL (gives that URL the event data).', 'POST', `${R}/hooks`, [...OR, ...hookInputs(true)], HOOK_OUT, 'destructive', { bodyTemplate: hookBody }),
  t('update_repo_webhook', 'Update Repository Webhook', 'Change a webhook\'s URL, events, secret or state.', 'PATCH', `${R}/hooks/{{hook_id}}`, [...OR, path('hook_id', 'Webhook ID', 'number'), ...hookInputs(false)], HOOK_OUT, 'destructive', { bodyTemplate: '{"active":{{active}},"events":{{events}},"config":{"url":{{url}},"content_type":{{content_type}},"secret":{{webhook_secret}},"insecure_ssl":{{insecure_ssl}}}}' }),
  t('delete_repo_webhook', 'Delete Repository Webhook', 'Delete a repository webhook.', 'DELETE', `${R}/hooks/{{hook_id}}`, [...OR, path('hook_id', 'Webhook ID', 'number')], OK, 'destructive'),
  t('ping_repo_webhook', 'Ping Repository Webhook', 'Send a ping event to a webhook.', 'POST', `${R}/hooks/{{hook_id}}/pings`, [...OR, path('hook_id', 'Webhook ID', 'number')], OK, 'write'),
  t('list_webhook_deliveries', 'List Webhook Deliveries', 'Recent deliveries of a repository webhook (status, event, duration).', 'GET', `${R}/hooks/{{hook_id}}/deliveries`, [...OR, path('hook_id', 'Webhook ID', 'number'), query('cursor', 'next_cursor from the previous call'), ...PAGING], [...LIST, o('next_cursor')], 'read'),
  t('redeliver_webhook_delivery', 'Redeliver Webhook Delivery', 'Send a past delivery again.', 'POST', `${R}/hooks/{{hook_id}}/deliveries/{{delivery_id}}/attempts`, [...OR, path('hook_id', 'Webhook ID', 'number'), path('delivery_id', 'Delivery ID', 'number')], OK, 'write'),
  t('list_org_webhooks', 'List Organization Webhooks', 'Webhooks of an organization.', 'GET', '/orgs/{{org}}/hooks', [ORG, ...PAGING], LIST, 'read'),
  t('create_org_webhook', 'Create Organization Webhook', 'Send organization-wide events to a URL.', 'POST', '/orgs/{{org}}/hooks', [ORG, ...hookInputs(true)], HOOK_OUT, 'destructive', { bodyTemplate: hookBody }),
  t('delete_org_webhook', 'Delete Organization Webhook', 'Delete an organization webhook.', 'DELETE', '/orgs/{{org}}/hooks/{{hook_id}}', [ORG, path('hook_id', 'Webhook ID', 'number')], OK, 'destructive'),
]

/* ── Search ── */
const SEARCH_INPUTS = (example: string): Input[] => [required(query('q', `Search query in GitHub syntax, e.g. ${example}`)), query('sort', 'Sort field (depends on the search)'), query('order', 'desc (default) or asc'), ...PAGING]
const SEARCHES: ReferenceTemplate[] = [
  t('search_code', 'Search Code', 'Search file contents across repositories the token can see.', 'GET', '/search/code', SEARCH_INPUTS('"AWS_SECRET" org:my-org language:yaml'), SEARCH, 'read'),
  t('search_issues', 'Search Issues And Pull Requests', 'Search issues and pull requests.', 'GET', '/search/issues', SEARCH_INPUTS('repo:my-org/api is:pr is:open review:required'), SEARCH, 'read'),
  t('search_repos', 'Search Repositories', 'Search repositories.', 'GET', '/search/repositories', SEARCH_INPUTS('org:my-org archived:false topic:service'), SEARCH, 'read'),
]

/* ── Security alerts (read) ── */
const SECURITY: ReferenceTemplate[] = [
  t('list_dependabot_alerts', 'List Dependabot Alerts', 'Dependabot alerts of a repository.', 'GET', `${R}/dependabot/alerts`, [...OR, query('state', 'auto_dismissed, dismissed, fixed or open'), query('severity', 'low, medium, high or critical'), query('ecosystem', 'npm, pip, maven …'), query('package', 'Package name'), query('scope', 'development or runtime'), ...PAGING], LIST, 'read'),
  t('list_org_dependabot_alerts', 'List Organization Dependabot Alerts', 'Dependabot alerts across an organization.', 'GET', '/orgs/{{org}}/dependabot/alerts', [ORG, query('state', 'auto_dismissed, dismissed, fixed or open'), query('severity', 'low, medium, high or critical'), query('ecosystem', 'Ecosystem'), ...PAGING], LIST, 'read'),
  t('get_dependabot_alert', 'Get Dependabot Alert', 'One Dependabot alert with its advisory.', 'GET', `${R}/dependabot/alerts/{{alert_number}}`, [...OR, path('alert_number', 'Alert number', 'number')], [...ALERT_OUT, o('dependency', 'object'), o('security_advisory', 'object'), o('security_vulnerability', 'object')], 'read'),
  t('list_code_scanning_alerts', 'List Code Scanning Alerts', 'Code scanning alerts of a repository.', 'GET', `${R}/code-scanning/alerts`, [...OR, query('state', 'open, closed, dismissed or fixed'), query('severity', 'critical, high, medium, low, warning, note or error'), query('tool_name', 'e.g. CodeQL'), query('ref', 'Branch ref, e.g. refs/heads/main'), ...PAGING], LIST, 'read'),
  t('list_org_code_scanning_alerts', 'List Organization Code Scanning Alerts', 'Code scanning alerts across an organization.', 'GET', '/orgs/{{org}}/code-scanning/alerts', [ORG, query('state', 'open, closed, dismissed or fixed'), query('severity', 'Severity'), ...PAGING], LIST, 'read'),
  t('get_code_scanning_alert', 'Get Code Scanning Alert', 'One code scanning alert.', 'GET', `${R}/code-scanning/alerts/{{alert_number}}`, [...OR, path('alert_number', 'Alert number', 'number')], [...ALERT_OUT, o('rule', 'object'), o('tool', 'object'), o('most_recent_instance', 'object')], 'read'),
  t('list_secret_scanning_alerts', 'List Secret Scanning Alerts', 'Secret scanning alerts of a repository (the leaked secret values are hidden).', 'GET', `${R}/secret-scanning/alerts?hide_secret=true`, [...OR, query('state', 'open or resolved'), query('secret_type', 'Comma-separated secret types'), ...PAGING], LIST, 'read'),
]

/* ── Escape hatches ── */
const GENERIC: ReferenceTemplate[] = [
  t('call_api', 'Call Any GitHub REST API', 'Call any REST endpoint of this GitHub server with the connector\'s credentials: method, path (e.g. /repos/my-org/api/branches), optional query and JSON body. Treated as destructive: an agent always asks first.', '{{method}}', '{{path}}',
    [{ name: 'method', type: 'string', required: true, description: 'GET, POST, PUT, PATCH or DELETE', location: 'path' }, { name: 'path', type: 'string', required: true, description: 'API path starting with /, e.g. /orgs/my-org/actions/runners', location: 'path' }, { name: 'query', type: 'string', required: false, description: 'Query string, e.g. per_page=100&state=all', location: 'query' }, body('body', 'JSON body', 'object')],
    [o('items', 'array'), o('success', 'boolean')], 'destructive', { bodyTemplate: '{{body}}' }),
  t('graphql_query', 'GitHub GraphQL Query', 'Run a GraphQL query or mutation against GitHub\'s GraphQL API. Treated as destructive (mutations change data).', 'POST', '/graphql',
    [body('query', 'GraphQL document', 'string', true), body('variables', 'Variables as a JSON object', 'object')], [o('data', 'object'), o('errors', 'array')], 'destructive', { bodyTemplate: json({ query: 'query', variables: 'variables' }) }),
]

export const GITHUB_TEMPLATE_GROUPS: Array<{ id: string; title: string; templates: ReferenceTemplate[] }> = [
  { id: 'meta', title: 'Account and rate limit', templates: META },
  { id: 'repos', title: 'Repositories, collaborators and protection', templates: REPOS },
  { id: 'branches', title: 'Branches, commits and statuses', templates: BRANCHES },
  { id: 'contents', title: 'File contents', templates: CONTENTS },
  { id: 'issues', title: 'Issues, comments, labels and milestones', templates: ISSUES },
  { id: 'pulls', title: 'Pull requests and reviews', templates: PULLS },
  { id: 'releases', title: 'Releases and tags', templates: RELEASES },
  { id: 'actions', title: 'Actions: workflows, runs, logs, secrets and variables', templates: ACTIONS },
  { id: 'deployments', title: 'Environments and deployments', templates: DEPLOYMENTS },
  { id: 'orgs', title: 'Organizations, members and teams', templates: ORGS },
  { id: 'webhooks', title: 'Webhooks', templates: WEBHOOKS },
  { id: 'search', title: 'Search', templates: SEARCHES },
  { id: 'security', title: 'Security alerts', templates: SECURITY },
  { id: 'generic', title: 'Any API (escape hatches)', templates: GENERIC },
]

export const GITHUB_REFERENCE_TEMPLATES: ReferenceTemplate[] = GITHUB_TEMPLATE_GROUPS.flatMap((g) => g.templates)
