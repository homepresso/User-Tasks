/**
 * Retention policy constants and types: client-safe (no server imports), so
 * client components can import them without pulling the server DB layer into
 * the browser bundle (pen test 2026-12-09 V-4; lib/retention-policy-api.ts
 * re-exports everything here).
 */

/**
 * Retention scopes (retention_policies.applies_to). `forms`: the policy can be
 * assigned to a reusable form and governs its submissions (purge modes delete
 * due submissions and their stored files; review modes open a review of the
 * form). A submission's retention follows its form, so there is no separate
 * per-submission scope.
 */
export const RETENTION_APPLIES_TO = ['data_tables', 'data_rows', 'roles', 'forms'] as const
export const RETENTION_POLICY_MODES = ['review', 'review_on_exact_date', 'purge_on', 'purge_on_exact_date', 'keep_forever'] as const
export const RETENTION_DURATION_UNITS = ['days', 'months', 'years'] as const
export const RETENTION_ASSIGNMENT_TARGETS = ['data_table', 'data_row', 'role', 'form'] as const

export type RetentionAppliesTo = typeof RETENTION_APPLIES_TO[number]
export type RetentionPolicyMode = typeof RETENTION_POLICY_MODES[number]
export type RetentionDurationUnit = typeof RETENTION_DURATION_UNITS[number]
export type RetentionAssignmentTarget = typeof RETENTION_ASSIGNMENT_TARGETS[number]

export const RETENTION_ASSIGNMENT_TABLE_MAP: Record<RetentionAssignmentTarget, { table: string; scope: RetentionAppliesTo }> = {
  data_table: { table: 'custom_tables', scope: 'data_tables' },
  data_row: { table: 'custom_table_rows', scope: 'data_rows' },
  role: { table: 'roles', scope: 'roles' },
  form: { table: 'forms', scope: 'forms' },
}

/** Retention-policy modes that delete data (refused on roles, which support review only). */
export const PURGE_MODES: ReadonlySet<string> = new Set(['purge_on', 'purge_on_exact_date'])

/** Human label of a retention scope (UI chips, messages). */
export const RETENTION_SCOPE_LABELS: Record<RetentionAppliesTo, string> = {
  data_tables: 'Tables / Lists',
  data_rows: 'Rows',
  roles: 'Roles',
  forms: 'Forms (submissions)',
}
