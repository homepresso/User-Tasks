/**
 * Instance limits registry: every operational limit an instance administrator
 * can see (and, unless it is fixed, change without a redeploy) in
 * Settings → Limits, `usertasks-admin limits` and /api/v1/instance/limits.
 *
 * Pure data, safe in the browser: no database or server imports. Values are
 * resolved by ./resolve (precedence) and read through ./state (synchronous,
 * cached) or ./server (async, primes the caches).
 *
 * Precedence, highest first (docs: Self-hosting → Limits):
 *   1. pinned environment value: a key listed in LIMITS_PINNED (or `*`)
 *      uses its environment variable (or the default) and cannot be changed
 *      from the UI, the CLI or the API;
 *   2. workspace override (limits marked `workspace`), set by an instance admin;
 *   3. instance setting (`limits.<key>` in instance_settings);
 *   4. the limit's environment variable (`env`, or LIMIT_<KEY> for limits
 *      that had none);
 *   5. the default: exactly the value the code used before this registry.
 *
 * Every value is clamped to [min, max]. `max` is a hard safety ceiling
 * (`ceiling` says why: memory, a platform limit, a database clamp); `fixed`
 * limits are shown for reference only (`fixed` says why and how to change it).
 */

export const LIMIT_CATEGORIES = [
  'uploads', 'imports', 'data_tables', 'reports', 'workflows', 'agents', 'api',
  'documents', 'media', 'jobs', 'integrations', 'packages', 'email', 'realtime', 'platform',
] as const
export type LimitCategory = (typeof LIMIT_CATEGORIES)[number]

export const LIMIT_CATEGORY_LABELS: Record<LimitCategory, string> = {
  uploads: 'Uploads and attachments',
  imports: 'Spreadsheet and file imports',
  data_tables: 'Data tables',
  reports: 'Reports and exports',
  workflows: 'Workflows',
  agents: 'Agents and AI',
  api: 'API and webhooks',
  documents: 'Document steps',
  media: 'Media steps',
  jobs: 'Background jobs',
  integrations: 'Integrations and custom actions',
  packages: 'Packages',
  email: 'Outbound email',
  realtime: 'Live updates',
  platform: 'Platform (fixed)',
}

export type LimitUnit = 'bytes' | 'mb' | 'count' | 'rows' | 'cells' | 'ms' | 'seconds' | 'minutes' | 'hours' | 'days' | 'per_minute' | 'per_hour' | 'per_day'

export interface LimitDef {
  /** `<category>.<name>`; stored as the instance setting `limits.<key>`. */
  key: string
  label: string
  description: string
  category: LimitCategory
  unit: LimitUnit
  default: number
  min: number
  /** Hard safety ceiling. */
  max: number
  /** Why `max` is the ceiling. */
  ceiling: string
  /** What goes wrong when it is raised too far. */
  risk: string
  /** Where it applies (shown in the UI and docs). */
  appliesTo: string
  /** Existing environment variable; limits without one read LIMIT_<KEY> (limitEnvName). */
  env?: string
  /** Whether an instance admin may override it for one workspace. */
  workspace?: boolean
  /** Lower ceiling on a platform (shown as a warning above it). */
  platform?: { vercel?: number; note: string }
  /** Shown for reference only: the reason and how to change it. */
  fixed?: string
  /** Fractions allowed (default: whole numbers only, except `mb`). */
  fractional?: boolean
  /**
   * An environment value below the minimum (zero and negatives included) is
   * clamped up instead of ignored — how these limits parsed their variables
   * before the registry.
   */
  clampEnv?: boolean
  /** A fractional environment value is ignored (not floored), as these limits parsed it before. */
  envInteger?: boolean
}

const KB = 1024
const MB = 1024 * 1024
const GB = 1024 * MB

const VERCEL_BODY = 'Vercel functions refuse request bodies over about 4.5 MB, whatever this is set to.'
const SERVERLESS_TIME = 'Serverless functions stop at their maxDuration (60 s on most routes), whatever this is set to.'

export const LIMITS: readonly LimitDef[] = [
  /* ── Uploads ─────────────────────────────────────────────────────────── */
  {
    key: 'uploads.form_attachment_max_mb', label: 'Largest attachment', category: 'uploads', unit: 'mb', default: 25, min: 0.1, max: 45,
    env: 'FORM_ATTACHMENT_MAX_MB', workspace: true,
    description: 'Largest single file in a form Attachments or Image field, a task attachment or a workflow step reading one. A field can only set a lower size.',
    appliesTo: 'Forms (Attachments, Image), task attachments, public forms',
    ceiling: 'Server actions and the app proxy accept 50 MB bodies and Supabase Storage refuses files over 50 MiB; 45 MB leaves room for the upload envelope.',
    risk: 'Larger files take more storage and more memory in workflow steps that read them.',
  },
  {
    key: 'uploads.form_attachment_pending_limit', label: 'Pending uploads per person', category: 'uploads', unit: 'count', default: 200, min: 1, max: 100_000,
    env: 'FORM_ATTACHMENT_PENDING_LIMIT', workspace: true,
    description: 'Uploaded files one person may hold in a workspace before the form or task they belong to is saved.',
    appliesTo: 'Form and task attachment uploads',
    ceiling: 'Orphaned uploads stay in storage until housekeeping removes them.',
    risk: 'More storage used by abandoned uploads.',
  },
  {
    key: 'uploads.form_attachment_pending_hours', label: 'Keep pending uploads for', category: 'uploads', unit: 'hours', default: 24, min: 1, max: 336,
    env: 'FORM_ATTACHMENT_PENDING_HOURS',
    description: 'Hours an upload that was never saved with a form or task is kept before housekeeping removes it.',
    appliesTo: 'Attachment housekeeping',
    ceiling: 'Two weeks: longer only keeps abandoned files.', risk: 'Storage bloat.',
  },
  {
    key: 'uploads.direct_upload_window_minutes', label: 'Direct upload window', category: 'uploads', unit: 'minutes', default: 15, min: 1, max: 120,
    env: 'FORM_ATTACHMENT_UPLOAD_WINDOW_MINUTES',
    description: 'How long a signed direct-to-storage upload URL stays valid between starting and finishing an upload.',
    appliesTo: 'Direct uploads (Supabase, S3, Azure Blob, Google Cloud Storage)',
    ceiling: 'Signed upload URLs are bearer credentials: a long window widens the exposure if one leaks.', risk: 'Leaked upload URLs stay usable longer.',
  },
  {
    key: 'uploads.task_attachments_per_task', label: 'Attachments per task', category: 'uploads', unit: 'count', default: 100, min: 1, max: 10_000,
    env: 'TASK_ATTACHMENT_MAX_PER_TASK', workspace: true,
    description: 'Files one task can carry.',
    appliesTo: 'Task attachments (UI, API, MCP)',
    ceiling: 'Every attachment is listed with the task.', risk: 'Larger task payloads and slower task panels.',
  },
  {
    key: 'uploads.task_attachment_deleted_retention_days', label: 'Keep deleted task attachments for', category: 'uploads', unit: 'days', default: 30, min: 0, max: 3650,
    env: 'TASK_ATTACHMENT_DELETED_RETENTION_DAYS',
    description: 'Days a deleted task attachment is kept (restorable) before the cleanup job removes the file. 0 removes it at once.',
    appliesTo: 'Task attachment cleanup', ceiling: 'Ten years.', risk: 'Storage used by deleted files.',
  },
  {
    key: 'uploads.workflow_file_read_max_bytes', label: 'Largest file a workflow step reads', category: 'uploads', unit: 'bytes', default: 50 * MB, min: 1 * MB, max: 500 * MB,
    description: 'Largest stored file (form attachment, task attachment) a workflow step loads into memory.',
    appliesTo: 'Workflow steps that read attachments',
    ceiling: 'The whole file is held in the worker\'s memory.', risk: 'Worker out-of-memory, taking other jobs on it down.',
  },
  {
    key: 'uploads.data_table_file_max_bytes', label: 'Data table file column upload', category: 'uploads', unit: 'bytes', default: 45 * MB, min: 1 * MB, max: 45 * MB,
    description: 'Largest file uploaded into a data table file column.',
    appliesTo: 'Data table file cells',
    ceiling: 'Uploaded through a server action (50 MB body limit) into storage (Supabase: 50 MiB per file).',
    risk: 'Uploads above the body limit are cut off.', platform: { vercel: 4 * MB, note: VERCEL_BODY },
  },
  {
    key: 'uploads.knowledge_file_max_bytes', label: 'Agent knowledge file', category: 'uploads', unit: 'bytes', default: 20 * MB, min: 1 * MB, max: 45 * MB,
    description: 'Largest document added to an agent\'s knowledge.',
    appliesTo: 'Agents → Knowledge',
    ceiling: 'Uploaded through a server action (50 MB body limit); text is extracted in memory.',
    risk: 'Memory used by text extraction.', platform: { vercel: 4 * MB, note: VERCEL_BODY },
  },

  /* ── Imports ─────────────────────────────────────────────────────────── */
  {
    key: 'imports.max_file_bytes', label: 'Largest import file', category: 'imports', unit: 'bytes', default: 25 * MB, min: 1 * MB, max: 100 * MB,
    workspace: true,
    description: 'Largest CSV, TSV or Excel file imported into a data table (as uploaded; gzip is checked unpacked).',
    appliesTo: 'Data table import (UI wizard, API, CLI, MCP)',
    ceiling: 'Spreadsheets are parsed in memory: a 25 MB .xlsx already holds about 50,000 rows by 60 columns.',
    risk: 'Worker memory and import time.',
  },
  {
    key: 'imports.max_rows', label: 'Rows per import', category: 'imports', unit: 'rows', default: 50_000, min: 1, max: 500_000,
    workspace: true,
    description: 'Data rows (header excluded) one import may contain. A sheet may hold twice as many rows including blanks.',
    appliesTo: 'Data table import', ceiling: 'Every row is validated and written in batches within one job.',
    risk: 'Long-running import jobs and memory.',
  },
  {
    key: 'imports.max_columns', label: 'Columns per import', category: 'imports', unit: 'count', default: 200, min: 1, max: 500,
    description: 'Columns one imported file may have.',
    appliesTo: 'Data table import', ceiling: 'Each column becomes a key in every row\'s JSON.', risk: 'Row size and memory.',
  },
  {
    key: 'imports.max_cell_chars', label: 'Characters per imported cell', category: 'imports', unit: 'count', default: 32_000, min: 100, max: 1_000_000,
    description: 'Characters one imported cell may hold.',
    appliesTo: 'Data table import', ceiling: 'Rows are stored as JSON; very large cells slow every read of the table.', risk: 'Row size.',
  },
  {
    key: 'imports.batch_size', label: 'Rows written per database call', category: 'imports', unit: 'rows', default: 500, min: 50, max: 1000,
    description: 'Rows an import writes in one database call.',
    appliesTo: 'Data table import', ceiling: 'Each batch is one request to the database API; large batches hit payload and statement-time limits.', risk: 'Failed batches (timeouts, payload too large).',
  },
  {
    key: 'imports.sync_rows', label: 'Rows imported inline', category: 'imports', unit: 'rows', default: 5000, min: 100, max: 20_000,
    description: 'Imports with more valid rows than this run as a background job instead of inside the request.',
    appliesTo: 'Data table import (UI, API, MCP)', ceiling: 'An inline import must finish inside one request.',
    risk: 'Requests cut off by the function time limit.', platform: { vercel: 5000, note: SERVERLESS_TIME },
  },
  {
    key: 'imports.xlsx_max_cells', label: 'Excel cells per workbook', category: 'imports', unit: 'cells', default: 10_100_000, min: 100_000, max: 25_000_000,
    description: 'Cells an Excel workbook may contain across all sheets, checked before it is parsed.',
    appliesTo: 'Excel imports', ceiling: 'The parser keeps one object per cell in memory.', risk: 'Worker out-of-memory on huge workbooks.',
  },
  {
    key: 'imports.xlsx_max_inflated_bytes', label: 'Excel unpacked size', category: 'imports', unit: 'bytes', default: 512 * MB, min: 64 * MB, max: 2 * GB,
    description: 'Total unpacked size of an Excel workbook\'s parts (guards against zip bombs).',
    appliesTo: 'Excel imports', ceiling: 'Unpacking streams in constant memory but costs CPU time per byte.', risk: 'CPU time spent on zip bombs.',
  },
  {
    key: 'imports.importer_max_mb', label: 'Form importer upload', category: 'imports', unit: 'mb', default: 20, min: 1, max: 100,
    env: 'IMPORT_MAX_MB',
    description: 'Total size of the files given to a form / workflow importer (Nintex, K2, PDF and others).',
    appliesTo: 'Importers', ceiling: 'Archives are unpacked and parsed in memory.', risk: 'Memory and importer time.',
    platform: { vercel: 4, note: VERCEL_BODY },
  },
  {
    key: 'imports.infopath_max_mb', label: 'InfoPath form template', category: 'imports', unit: 'mb', default: 20, min: 1, max: 100,
    env: 'INFOPATH_MAX_MB',
    description: 'Largest InfoPath form template (.xsn) accepted.',
    appliesTo: 'InfoPath import', ceiling: 'The cabinet is unpacked and parsed in memory.', risk: 'Memory.',
    platform: { vercel: 4, note: VERCEL_BODY },
  },
  {
    key: 'imports.package_table_rows', label: 'Data rows per table in a package', category: 'imports', unit: 'rows', default: 10_000, min: 100, max: 100_000,
    description: 'Rows of one data table a package or config export carries.',
    appliesTo: 'Packages and config export', ceiling: 'Packages are built and installed in memory.', risk: 'Package size and install time.',
  },

  /* ── Data tables ─────────────────────────────────────────────────────── */
  {
    key: 'data_tables.grid_query_timeout_ms', label: 'Grid query time cap', category: 'data_tables', unit: 'ms', default: 8000, min: 1000, max: 60_000,
    env: 'DATA_GRID_QUERY_TIMEOUT_MS', workspace: true,
    description: 'Longest a data table grid page, count or grouping query may run before it is stopped.',
    appliesTo: 'Data table grids, list views, grouping',
    ceiling: 'The database functions clamp the deadline to 60 s (migration 20270131140000).', risk: 'Long queries hold database connections and CPU.',
  },
  {
    key: 'data_tables.grid_max_concurrent', label: 'Large grid queries at once (per server)', category: 'data_tables', unit: 'count', default: 4, min: 1, max: 64,
    env: 'DATA_GRID_MAX_CONCURRENT',
    description: 'Large grid queries one server process runs at the same time; more wait in a short queue.',
    appliesTo: 'Data table grids', ceiling: 'Each query holds a database connection (DATABASE_POOL_MAX defaults to 10).', risk: 'Database pool exhaustion.',
  },
  {
    key: 'data_tables.grid_max_concurrent_per_workspace', label: 'Large grid queries at once (per workspace)', category: 'data_tables', unit: 'count', default: 2, min: 1, max: 32,
    env: 'DATA_GRID_MAX_CONCURRENT_PER_WORKSPACE', workspace: true,
    description: 'Large grid queries one workspace runs at the same time across the instance.',
    appliesTo: 'Data table grids', ceiling: 'Keeps one busy workspace from starving the others.', risk: 'Noisy-neighbour database load.',
  },
  {
    key: 'data_tables.grid_queue_ms', label: 'Grid queue wait', category: 'data_tables', unit: 'ms', default: 2000, min: 0, max: 30_000,
    env: 'DATA_GRID_QUEUE_MS',
    description: 'How long a grid query waits for a free slot before it is refused as busy.',
    appliesTo: 'Data table grids', ceiling: 'Requests are held open while waiting.', risk: 'Slow pages under load.',
  },
  {
    key: 'data_tables.grid_slot_wait_ms', label: 'Grid slot poll interval', category: 'data_tables', unit: 'ms', default: 1000, min: 50, max: 30_000,
    env: 'DATA_GRID_SLOT_WAIT_MS',
    description: 'How often a waiting grid query checks for a free workspace slot.',
    appliesTo: 'Data table grids', ceiling: 'Lower values poll the cache store more often.', risk: 'Cache store load.',
  },
  {
    key: 'data_tables.grid_total_cache_ms', label: 'Row count cache', category: 'data_tables', unit: 'ms', default: 45_000, min: 0, max: 600_000,
    env: 'DATA_GRID_TOTAL_CACHE_MS',
    description: 'How long the total row count of a large table is cached. 0 counts every time.',
    appliesTo: 'Data table grids', ceiling: 'Ten minutes.', risk: 'Stale totals.',
  },
  {
    key: 'data_tables.grid_total_cache_min_rows', label: 'Cache row counts from', category: 'data_tables', unit: 'rows', default: 10_000, min: 0, max: 10_000_000,
    env: 'DATA_GRID_TOTAL_CACHE_MIN_ROWS',
    description: 'Tables with at least this many rows have their total count cached.',
    appliesTo: 'Data table grids', ceiling: 'Ten million.', risk: 'Counting very large tables on every page.',
  },
  {
    key: 'data_tables.bulk_delete_max_rows', label: 'Items per bulk delete', category: 'data_tables', unit: 'count', default: 5000, min: 100, max: 50_000,
    description: 'Items (rows, tasks, forms, …) one bulk delete may select.',
    appliesTo: 'Bulk delete (lists, data tables)', ceiling: 'Deletions are queued and processed in batches by the deletion queue.', risk: 'Long deletion jobs.',
  },

  /* ── Reports ─────────────────────────────────────────────────────────── */
  {
    key: 'reports.preview_max_rows', label: 'Report result rows', category: 'reports', unit: 'rows', default: 5000, min: 100, max: 50_000,
    workspace: true,
    description: 'Rows a report preview or saved report returns at most (a report can ask for fewer).',
    appliesTo: 'Reports, report widgets, MCP and OData reports', ceiling: 'Rows are read in pages of 1,000 and held in memory.', risk: 'Memory and slow report pages.',
  },
  {
    key: 'reports.chart_row_cap', label: 'Rows a chart aggregates', category: 'reports', unit: 'rows', default: 10_000, min: 1000, max: 100_000,
    description: 'Rows one report chart aggregates (newest first); larger results are flagged as truncated.',
    appliesTo: 'Report charts', ceiling: 'Each chart reads its rows in pages of 1,000, up to 8 charts at once.', risk: 'Database reads and memory per report view.',
  },
  {
    key: 'reports.export_max_rows', label: 'Rows per export', category: 'reports', unit: 'rows', default: 100_000, min: 1000, max: 1_000_000,
    workspace: true,
    description: 'Rows one report export (Excel / CSV) may contain.',
    appliesTo: 'Report export (inline and as a job)', ceiling: 'The workbook is built in memory before it is stored.', risk: 'Memory and job time.',
  },
  {
    key: 'reports.export_max_columns', label: 'Columns per export', category: 'reports', unit: 'count', default: 200, min: 10, max: 1000,
    description: 'Columns one report export may contain.',
    appliesTo: 'Report export', ceiling: 'The workbook is built in memory.', risk: 'Memory.',
  },
  {
    key: 'reports.submissions_csv_max_rows', label: 'Rows per submissions CSV', category: 'reports', unit: 'rows', default: 50_000, min: 1000, max: 500_000,
    description: 'Submissions one form submissions CSV download contains.',
    appliesTo: 'Forms → Submissions → Download CSV', ceiling: 'Built in memory inside one request.', risk: 'Memory and request time.',
  },
  {
    key: 'reports.rollup_cache_ttl_ms', label: 'Report rollup cache', category: 'reports', unit: 'ms', default: 20_000, min: 0, max: 300_000,
    env: 'REPORT_ROLLUP_CACHE_TTL_MS',
    description: 'How long rolled-up report figures are cached. 0 turns the cache off.',
    appliesTo: 'Report rollups (dashboards, widgets)', ceiling: 'Five minutes.', risk: 'Stale dashboard figures.',
  },
  {
    key: 'reports.odata_max_top', label: 'OData page size', category: 'reports', unit: 'rows', default: 500, min: 10, max: 1000,
    description: 'Largest $top an OData request may ask for.',
    appliesTo: 'OData feed (Excel, Power BI)', ceiling: 'The database API returns at most 1,000 rows per request.', risk: 'Larger responses.',
  },

  /* ── Workflows ───────────────────────────────────────────────────────── */
  {
    key: 'workflows.node_result_max_bytes', label: 'Stored step output', category: 'workflows', unit: 'bytes', default: 32 * KB, min: 1, max: 16 * MB,
    env: 'WORKFLOW_NODE_RESULT_MAX_BYTES',
    description: 'Largest copy of one step\'s output saved with the run (the step\'s full output stays available to later steps).',
    appliesTo: 'Run history', ceiling: 'Every step\'s copy is written to the run row.', risk: 'Large run rows and slow run pages.',
  },
  {
    key: 'workflows.trace_max_entries', label: 'Trace entries per run', category: 'workflows', unit: 'count', default: 5000, min: 1, max: 100_000,
    env: 'WORKFLOW_TRACE_MAX_ENTRIES',
    description: 'Execution trace entries kept per run (the first and last are kept, with a marker between).',
    appliesTo: 'Run history', ceiling: 'Stored as JSON on the run.', risk: 'Run row bloat.',
  },
  {
    key: 'workflows.log_max_entries', label: 'Log rows per run', category: 'workflows', unit: 'count', default: 5000, min: 1, max: 100_000,
    env: 'WORKFLOW_LOG_MAX_ENTRIES',
    description: 'Workflow log rows written per run (the first and last are kept, with a marker between).',
    appliesTo: 'Run logs', ceiling: 'One database row per entry.', risk: 'Log table growth.',
  },
  {
    key: 'workflows.pause_variables_max_bytes', label: 'Waiting run variables', category: 'workflows', unit: 'bytes', default: 16 * MB, min: 1, max: 256 * MB,
    env: 'WORKFLOW_PAUSE_VARIABLES_MAX_BYTES',
    description: 'Largest set of variables a run waiting for a task, a delay or an event may keep.',
    appliesTo: 'Waiting runs', ceiling: 'Stored as one JSON value (PostgreSQL handles at most ~255 MB per value) and loaded in full to resume.', risk: 'Memory on resume, slow checkpoints.',
  },
  {
    key: 'workflows.max_steps_per_run', label: 'Steps per run', category: 'workflows', unit: 'count', default: 200_000, min: 1, max: 10_000_000,
    env: 'WORKFLOW_MAX_STEPS_PER_RUN', workspace: true,
    description: 'Steps (every loop iteration and Go To jump counted) one run segment may take before it fails.',
    appliesTo: 'Workflow runs', ceiling: 'Stops runaway loops before they exhaust worker memory.', risk: 'A runaway loop holding a worker for hours.',
  },
  {
    key: 'workflows.max_run_ms', label: 'Run time per segment', category: 'workflows', unit: 'ms', default: 6 * 3_600_000, min: 1, max: 7 * 86_400_000,
    env: 'WORKFLOW_MAX_RUN_MS', workspace: true,
    description: 'Longest one run segment may run (waiting for a task or a long delay ends a segment).',
    appliesTo: 'Workflow runs', ceiling: 'Seven days.', risk: 'Worker slots held for days.',
  },
  {
    key: 'workflows.max_subworkflow_depth', label: 'Sub-workflow nesting', category: 'workflows', unit: 'count', default: 10, min: 1, max: 50,
    env: 'WORKFLOW_MAX_SUBWORKFLOW_DEPTH',
    description: 'How deep Call Sub-workflow may nest.',
    appliesTo: 'Call Sub-workflow', ceiling: 'Each level holds its own run in memory.', risk: 'Runaway recursion.',
  },
  {
    key: 'workflows.download_max_bytes', label: 'Download size', category: 'workflows', unit: 'bytes', default: 100 * MB, min: 1, max: 1 * GB,
    env: 'WORKFLOW_DOWNLOAD_MAX_BYTES',
    description: 'Largest response an HTTP Request, download, CSV or Excel step reads.',
    appliesTo: 'HTTP Request, Download File, Read CSV / Excel', ceiling: 'The response is held in the worker\'s memory.', risk: 'Worker out-of-memory.',
  },
  {
    key: 'workflows.email_attachment_max_files', label: 'Email step attachments', category: 'workflows', unit: 'count', default: 20, min: 1, max: 100,
    description: 'Files one Send Email step attaches.',
    appliesTo: 'Send Email step', ceiling: 'Email providers limit message size.', risk: 'Messages refused by the email provider.',
  },
  {
    key: 'workflows.email_attachment_max_bytes', label: 'Email step attachment size', category: 'workflows', unit: 'bytes', default: 25 * MB, min: 1 * MB, max: 40 * MB,
    description: 'Total size of the files one Send Email step attaches (before encoding, which adds about a third).',
    appliesTo: 'Send Email step', ceiling: 'The largest provider limits are about 40 MB (Resend, SES v2); Microsoft Graph and Azure Communication Services allow less.', risk: 'Messages refused by the email provider.',
  },
  {
    key: 'workflows.sftp_max_bytes', label: 'SFTP file size', category: 'workflows', unit: 'bytes', default: 25 * MB, min: 1, max: 1 * GB,
    env: 'SFTP_MAX_BYTES',
    description: 'Largest file an SFTP step uploads or downloads.',
    appliesTo: 'SFTP step', ceiling: 'Files are held in memory.', risk: 'Worker memory.',
  },
  {
    key: 'workflows.queue_concurrency', label: 'Workflow jobs at once', category: 'workflows', unit: 'count', default: 5, min: 1, max: 50,
    env: 'WORKFLOW_CONCURRENCY',
    description: 'Workflow jobs one processor invocation runs at the same time.',
    appliesTo: 'Workflow queue processor', ceiling: 'The queue claim function returns at most 100 jobs; each job uses memory and a database connection.', risk: 'Memory and database pool exhaustion.',
  },
  {
    key: 'workflows.max_jobs_per_workspace', label: 'Jobs in progress per workspace', category: 'workflows', unit: 'count', default: 0, min: 0, max: 1000,
    workspace: true,
    description: 'Workflow jobs one workspace may have in progress at once across every processor; more wait until one finishes, and other workspaces get the free slots. 0 = automatic: no cap while the instance has one workspace, otherwise half of WORKFLOW_CONCURRENCY (at least 2).',
    appliesTo: 'Workflow queue (claim)', ceiling: 'Counted when a processor claims jobs.',
    risk: 'Too high: one workspace\'s long jobs hold every slot and other workspaces wait. Too low: a busy workspace\'s jobs queue longer.',
  },
  {
    key: 'workflows.lease_seconds', label: 'Job lease', category: 'workflows', unit: 'seconds', default: 120, min: 15, max: 3600,
    env: 'WORKFLOW_LEASE_SECONDS',
    description: 'Lease a processor holds on a running job; a crashed processor\'s jobs are recovered when it runs out.',
    appliesTo: 'Workflow queue', ceiling: 'The database clamps leases to one hour.', risk: 'Slower recovery after a crash.',
  },
  {
    key: 'workflows.processor_budget_ms', label: 'Processor time budget', category: 'workflows', unit: 'ms', default: 50_000, min: 1, max: 3_600_000,
    env: 'WORKFLOW_PROCESSOR_BUDGET_MS',
    description: 'Time after which a processor invocation starts no new job.',
    appliesTo: 'Workflow queue processor (cron, tick, worker)', ceiling: 'One hour.', risk: 'Invocations cut off by the platform mid-job.',
    platform: { vercel: 55_000, note: SERVERLESS_TIME },
  },
  {
    key: 'workflows.processing_wait_timeout_ms', label: 'Wait for queued work', category: 'workflows', unit: 'ms', default: 55_000, min: 1000, max: 900_000,
    env: 'PROCESSING_WAIT_TIMEOUT_MS',
    description: 'How long a caller waits for queued work whose result it needs (processing tier).',
    appliesTo: 'Processing tier', ceiling: 'Fifteen minutes.', risk: 'Requests cut off by the platform.',
    platform: { vercel: 55_000, note: SERVERLESS_TIME },
  },

  /* ── Agents ──────────────────────────────────────────────────────────── */
  {
    key: 'agents.exec_per_actor_per_minute', label: 'Agent runs per person', category: 'agents', unit: 'per_minute', default: 20, min: 1, max: 1000,
    workspace: true,
    description: 'Agent executions one person (or API key) may start per minute.',
    appliesTo: 'Agents (UI, API, MCP)', ceiling: 'Model provider cost and rate limits.', risk: 'Runaway AI spend.',
  },
  {
    key: 'agents.exec_per_workspace_per_minute', label: 'Agent runs per workspace', category: 'agents', unit: 'per_minute', default: 60, min: 1, max: 10_000,
    workspace: true,
    description: 'Agent executions one workspace may start per minute.',
    appliesTo: 'Agents (UI, API, MCP)', ceiling: 'Model provider cost and rate limits.', risk: 'Runaway AI spend.',
  },
  {
    key: 'agents.assistant_messages_per_actor_per_minute', label: 'Agent chat messages per person', category: 'agents', unit: 'per_minute', default: 20, min: 1, max: 1000,
    workspace: true,
    description: 'Messages one person may send to the in-app Agent per minute (on top of the workspace\'s daily and monthly limits).',
    appliesTo: 'In-app Agent chat', ceiling: 'Model provider cost and rate limits.', risk: 'Runaway AI spend.',
  },
  {
    key: 'agents.assistant_messages_per_workspace_per_minute', label: 'Agent chat messages per workspace', category: 'agents', unit: 'per_minute', default: 120, min: 1, max: 10_000,
    workspace: true,
    description: 'Messages one workspace may send to the in-app Agent per minute.',
    appliesTo: 'In-app Agent chat', ceiling: 'Model provider cost and rate limits.', risk: 'Runaway AI spend.',
  },
  {
    key: 'agents.max_iterations_cap', label: 'Agent iterations ceiling', category: 'agents', unit: 'count', default: 50, min: 1, max: 500,
    workspace: true,
    description: 'Most tool-use iterations any agent may be configured with.',
    appliesTo: 'Agents', ceiling: 'Every iteration is a model call.', risk: 'Long, expensive runs.',
  },
  {
    key: 'agents.max_tokens_cap', label: 'Agent output tokens ceiling', category: 'agents', unit: 'count', default: 128_000, min: 256, max: 1_000_000,
    workspace: true,
    description: 'Most output tokens per model call any agent may be configured with (the model connection can set less).',
    appliesTo: 'Agents', ceiling: 'Model limits and cost.', risk: 'Expensive model calls.',
  },
  {
    key: 'agents.queue_concurrency', label: 'Queued agent runs at once', category: 'agents', unit: 'count', default: 3, min: 1, max: 10,
    env: 'AGENT_QUEUE_CONCURRENCY',
    description: 'Queued agent runs one worker batch runs at the same time.',
    appliesTo: 'Agent queue', ceiling: 'Model provider rate limits and memory.', risk: 'Provider throttling.',
  },
  {
    key: 'agents.retry_max_attempts', label: 'Model call attempts', category: 'agents', unit: 'count', default: 4, min: 1, max: 8, clampEnv: true,
    env: 'AGENT_RETRY_MAX_ATTEMPTS',
    description: 'Attempts per model call when the provider is busy or rate-limits.',
    appliesTo: 'Agents, in-app Agent', ceiling: 'Each attempt waits longer.', risk: 'Long runs while a provider is down.',
  },
  {
    key: 'agents.retry_max_wait_ms', label: 'Model retry wait', category: 'agents', unit: 'ms', default: 45_000, min: 0, max: 120_000, clampEnv: true,
    env: 'AGENT_RETRY_MAX_WAIT_MS',
    description: 'Total time spent waiting between model call retries.',
    appliesTo: 'Agents, in-app Agent', ceiling: 'Two minutes.', risk: 'Requests cut off by the platform.',
  },

  /* ── API and webhooks ────────────────────────────────────────────────── */
  {
    key: 'api.max_body_bytes', label: 'API request body', category: 'api', unit: 'bytes', default: 5 * MB, min: 1, max: 100 * MB, envInteger: true,
    env: 'API_MAX_BODY_BYTES',
    description: 'Largest JSON body /api/v1 and /api/mcp accept (files go through multipart or signed uploads).',
    appliesTo: 'REST API, MCP', ceiling: 'The body is parsed and validated in full in memory.', risk: 'Memory exhaustion from oversized requests.',
    platform: { vercel: 4 * MB, note: VERCEL_BODY },
  },
  {
    key: 'api.max_package_body_bytes', label: 'API package body', category: 'api', unit: 'bytes', default: 50 * MB, min: 1, max: 1 * GB, envInteger: true,
    env: 'API_MAX_PACKAGE_BODY_BYTES',
    description: 'Largest JSON body of endpoints that carry base64 packages or documents (imports, packages, OpenAPI documents).',
    appliesTo: 'REST API, MCP package tools', ceiling: 'Base64 is decoded in memory (about 2.3 times the body); the app proxy cuts bodies at FORM_UPLOAD_MAX_BODY_MB (50 MB unless rebuilt).', risk: 'Memory.',
    platform: { vercel: 4 * MB, note: VERCEL_BODY },
  },
  {
    key: 'api.webhook_max_body_bytes', label: 'Inbound webhook body', category: 'api', unit: 'bytes', default: 5 * MB, min: 1, max: 100 * MB,
    env: 'WEBHOOK_MAX_BODY_BYTES',
    description: 'Largest body a workflow webhook trigger accepts.',
    appliesTo: 'Webhook triggers', ceiling: 'The body is read into memory.', risk: 'Memory.',
    platform: { vercel: 4 * MB, note: VERCEL_BODY },
  },
  {
    key: 'api.webhook_rate_limit_per_minute', label: 'Calls per webhook', category: 'api', unit: 'per_minute', default: 1200, min: 1, max: 100_000,
    env: 'WEBHOOK_RATE_LIMIT_PER_MINUTE',
    description: 'Calls one webhook trigger accepts per minute.',
    appliesTo: 'Webhook triggers', ceiling: 'Each call queues a run.', risk: 'Workflow queue floods.',
  },
  {
    key: 'api.mcp_upload_max_bytes', label: 'MCP file upload', category: 'api', unit: 'bytes', default: 5 * MB, min: 1024, max: 50 * MB,
    description: 'Largest file an MCP tool call uploads (base64 in the message; it must also fit the API request body).',
    appliesTo: 'MCP file and task attachment tools', ceiling: 'Carried base64 in a JSON message.', risk: 'Memory.',
  },
  {
    key: 'api.requests_per_key_per_minute', label: 'Requests per API key', category: 'api', unit: 'per_minute', default: 1200, min: 1, max: 1_000_000,
    workspace: true,
    description: 'Sustained requests one API key or OAuth token may make per minute (a token bucket that holds 10 seconds of requests, at least 20, for bursts). Over it: 429 with Retry-After.',
    appliesTo: 'REST API, MCP, event streams', ceiling: 'Counted in the cache store (shared across servers with the postgres or redis store).',
    risk: 'One integration can use a server\'s whole capacity and slow every workspace.',
  },
  {
    key: 'api.requests_per_workspace_per_minute', label: 'API requests per workspace', category: 'api', unit: 'per_minute', default: 3000, min: 1, max: 10_000_000,
    workspace: true,
    description: 'Sustained requests all API keys and OAuth tokens of one workspace may make per minute together (a token bucket that holds 10 seconds of requests). Over it: 429 with Retry-After.',
    appliesTo: 'REST API, MCP, event streams', ceiling: 'Counted in the cache store (shared across servers with the postgres or redis store).',
    risk: 'One workspace can use a server\'s whole capacity and slow every other workspace.',
  },
  {
    key: 'api.event_streams_per_key', label: 'Event streams per API key', category: 'api', unit: 'count', default: 5, min: 1, max: 1000,
    workspace: true,
    description: 'Open /api/v1/events/stream connections one API key or OAuth token may hold at once. A crashed server\'s streams free up within a minute.',
    appliesTo: 'Event stream (Server-Sent Events)', ceiling: 'Each stream holds a server connection and polls the database every second.',
    risk: 'Connection and database poll exhaustion.',
  },
  {
    key: 'api.event_streams_per_workspace', label: 'Event streams per workspace', category: 'api', unit: 'count', default: 20, min: 1, max: 10_000,
    workspace: true,
    description: 'Open /api/v1/events/stream connections all keys of one workspace may hold at once.',
    appliesTo: 'Event stream (Server-Sent Events)', ceiling: 'Each stream holds a server connection and polls the database every second.',
    risk: 'Connection and database poll exhaustion.',
  },
  {
    key: 'api.auth_failures_per_ip_per_minute', label: 'Failed API sign-ins per IP', category: 'api', unit: 'per_minute', default: 60, min: 5, max: 100_000,
    description: 'Rejected API keys and tokens one client IP may present per minute. Past it the IP is answered 429 for the rest of the minute, before any lookup.',
    appliesTo: 'REST API, MCP', ceiling: 'Counted in the cache store.', risk: 'Key guessing and lookup floods.',
  },
  {
    key: 'api.legacy_key_checks_per_prefix_per_minute', label: 'Legacy key checks per prefix', category: 'api', unit: 'per_minute', default: 10, min: 1, max: 10_000,
    description: 'bcrypt checks per minute for one key prefix. Only keys created before SHA-256 lookups need one, once, before they are upgraded.',
    appliesTo: 'REST API, MCP', ceiling: 'Each check is about 90 ms of CPU that blocks the server.', risk: 'A flood of wrong secrets on a known prefix stalls a server.',
  },
  {
    key: 'api.legacy_key_checks_concurrent', label: 'Legacy key checks at once', category: 'api', unit: 'count', default: 2, min: 1, max: 32,
    description: 'bcrypt checks of not-yet-upgraded API keys one server runs at once; more are answered 503 with Retry-After.',
    appliesTo: 'REST API, MCP', ceiling: 'bcrypt blocks the server\'s event loop.', risk: 'Every request on the server waits behind the checks.',
  },
  {
    key: 'api.trusted_proxy_hops', label: 'Reverse proxies in front', category: 'api', unit: 'count', default: 0, min: 0, max: 10,
    env: 'TRUSTED_PROXY_HOPS',
    description: 'Reverse proxies or load balancers in front of the app that append X-Forwarded-For: the client address for per-IP rate limits, lockouts and audit is that many entries from the right. 0 = the app is reached directly: the socket address, and forwarding headers are ignored.',
    appliesTo: 'Per-IP rate limits, sign-in lockouts, audit', ceiling: 'Set by the installer and the setup wizard.',
    risk: 'Too high: clients can choose their own address and dodge per-IP limits. Too low behind a proxy: every visitor shares the proxy\'s address and trips the limits together.',
  },

  /* ── Outbound email (lib/email.ts outboundEmailBudget; pen test SURF-FM-1 / SC-F6) ── */
  {
    key: 'email.invitations_per_workspace_per_hour', label: 'Invitation emails per workspace (hour)', category: 'email', unit: 'per_hour', default: 100, min: 1, max: 10_000,
    workspace: true,
    description: 'Invitation emails (new invitations and resends, including invitations sent when a task goes to someone outside the workspace) one workspace may send per hour.',
    appliesTo: 'Invitations (UI, API, CLI, MCP), task assignment to new people', ceiling: 'Email provider sending reputation.', risk: 'The workspace used to spam arbitrary addresses from the platform sender.',
  },
  {
    key: 'email.invitations_per_workspace_per_day', label: 'Invitation emails per workspace (day)', category: 'email', unit: 'per_day', default: 500, min: 1, max: 100_000,
    workspace: true,
    description: 'Invitation emails one workspace may send per day.',
    appliesTo: 'Invitations (UI, API, CLI, MCP), task assignment to new people', ceiling: 'Email provider sending reputation.', risk: 'Spam from the platform sender.',
  },
  {
    key: 'email.new_workspace_invitations_per_hour', label: 'Invitation emails per new workspace (hour)', category: 'email', unit: 'per_hour', default: 20, min: 1, max: 10_000,
    workspace: true,
    description: 'The hourly invitation allowance of a workspace younger than the new-workspace period (sign-ups are self-service).',
    appliesTo: 'Invitations of new workspaces', ceiling: 'Email provider sending reputation.', risk: 'Throwaway sign-ups used to spam.',
  },
  {
    key: 'email.new_workspace_invitations_per_day', label: 'Invitation emails per new workspace (day)', category: 'email', unit: 'per_day', default: 50, min: 1, max: 100_000,
    workspace: true,
    description: 'The daily invitation allowance of a workspace younger than the new-workspace period.',
    appliesTo: 'Invitations of new workspaces', ceiling: 'Email provider sending reputation.', risk: 'Throwaway sign-ups used to spam.',
  },
  {
    key: 'email.new_workspace_days', label: 'New-workspace period', category: 'email', unit: 'days', default: 7, min: 0, max: 365,
    description: 'How long a workspace counts as new (lower invitation allowances). 0 turns the new-workspace allowances off.',
    appliesTo: 'Invitations', ceiling: 'One year.', risk: 'None (a longer period only keeps the lower allowance longer).',
  },
  {
    key: 'email.invitation_resend_cooldown_minutes', label: 'Invitation resend cooldown', category: 'email', unit: 'minutes', default: 5, min: 0, max: 1440,
    workspace: true,
    description: 'Minimum time between two resends of the same invitation.',
    appliesTo: 'Resend invitation (UI, API, CLI, MCP)', ceiling: 'One day.', risk: 'One address bombarded with invitations.',
  },
  {
    key: 'email.invitation_resends_max', label: 'Resends per invitation', category: 'email', unit: 'count', default: 5, min: 1, max: 100,
    workspace: true,
    description: 'How many times one invitation can be resent (in 30 days).',
    appliesTo: 'Resend invitation (UI, API, CLI, MCP)', ceiling: 'A hundred resends.', risk: 'Spam to one address.',
  },
  {
    key: 'email.shares_per_workspace_per_hour', label: 'Sharing emails per workspace (hour)', category: 'email', unit: 'per_hour', default: 300, min: 1, max: 100_000,
    workspace: true,
    description: 'Emails telling people a task or a form draft was shared with them, or that a task was actioned on their behalf, per workspace per hour (the in-app notification is always sent).',
    appliesTo: 'Task sharing, form draft sharing, actions on behalf', ceiling: 'Email provider sending reputation.', risk: 'Email floods.',
  },
  {
    key: 'email.shares_per_workspace_per_day', label: 'Sharing emails per workspace (day)', category: 'email', unit: 'per_day', default: 2000, min: 1, max: 1_000_000,
    workspace: true,
    description: 'Sharing emails per workspace per day.',
    appliesTo: 'Task sharing, form draft sharing, actions on behalf', ceiling: 'Email provider sending reputation.', risk: 'Email floods.',
  },
  {
    key: 'email.workflow_per_workspace_per_hour', label: 'Workflow emails per workspace (hour)', category: 'email', unit: 'per_hour', default: 500, min: 1, max: 1_000_000,
    workspace: true,
    description: 'Messages the workflow Send Email step may send per workspace per hour.',
    appliesTo: 'Workflow Send Email step', ceiling: 'Email provider sending reputation and quota.', risk: 'A looping or abused workflow used to spam.',
  },
  {
    key: 'email.workflow_per_workspace_per_day', label: 'Workflow emails per workspace (day)', category: 'email', unit: 'per_day', default: 2000, min: 1, max: 10_000_000,
    workspace: true,
    description: 'Messages the workflow Send Email step may send per workspace per day.',
    appliesTo: 'Workflow Send Email step', ceiling: 'Email provider sending reputation and quota.', risk: 'A looping or abused workflow used to spam.',
  },
  {
    key: 'email.workflow_max_recipients', label: 'Recipients per workflow email', category: 'email', unit: 'count', default: 50, min: 1, max: 1000,
    workspace: true,
    description: 'Most addresses one Send Email step message may go to.',
    appliesTo: 'Workflow Send Email step', ceiling: 'Providers cap recipients per message (Resend 50, SES 50).', risk: 'Bulk mail through one step.',
  },

  /* ── Documents ───────────────────────────────────────────────────────── */
  {
    key: 'documents.max_input_mb', label: 'Document input', category: 'documents', unit: 'mb', default: 25, min: 1, max: 200, clampEnv: true,
    env: 'DOCUMENT_MAX_MB',
    description: 'Largest file the document steps (Read, Compare, Convert, PDF tools, Extract, Redact) and the PDF importer take.',
    appliesTo: 'Document steps, PDF importer', ceiling: 'Documents are parsed in memory.', risk: 'Worker memory.',
  },
  {
    key: 'documents.max_unpacked_mb', label: 'Office document unpacked', category: 'documents', unit: 'mb', default: 250, min: 10, max: 2000, clampEnv: true,
    env: 'DOCUMENT_MAX_UNPACKED_MB',
    description: 'Total unpacked size of a Word, Excel, PowerPoint or OpenDocument file.',
    appliesTo: 'Document steps', ceiling: 'Guards against zip bombs.', risk: 'Memory.',
  },
  {
    key: 'documents.max_pdf_pages', label: 'PDF pages read', category: 'documents', unit: 'count', default: 500, min: 1, max: 10_000, clampEnv: true,
    env: 'DOCUMENT_MAX_PDF_PAGES',
    description: 'PDF pages a document step reads at most.',
    appliesTo: 'Document steps', ceiling: 'CPU time per page.', risk: 'Slow steps.',
  },
  {
    key: 'documents.max_cells', label: 'Spreadsheet cells read', category: 'documents', unit: 'cells', default: 2_000_000, min: 10_000, max: 20_000_000,
    description: 'Spreadsheet cells a document step reads across all sheets.',
    appliesTo: 'Document steps', ceiling: 'Cells are held in memory.', risk: 'Worker memory.',
  },
  {
    key: 'documents.ocr_max_pages', label: 'OCR pages', category: 'documents', unit: 'count', default: 20, min: 1, max: 500, clampEnv: true,
    env: 'DOCUMENT_OCR_MAX_PAGES',
    description: 'Pages one OCR step recognises.',
    appliesTo: 'OCR', ceiling: 'Each page is a provider call (cost) and takes seconds.', risk: 'Cost and step time.',
  },
  {
    key: 'documents.ocr_timeout_seconds', label: 'OCR time budget', category: 'documents', unit: 'seconds', default: 120, min: 5, max: 900, clampEnv: true,
    env: 'DOCUMENT_OCR_TIMEOUT_SECONDS',
    description: 'Total time one OCR step may take.',
    appliesTo: 'OCR', ceiling: 'Fifteen minutes.', risk: 'Steps cut off by the platform.', platform: { vercel: 55, note: SERVERLESS_TIME },
  },
  {
    key: 'documents.timeout_seconds', label: 'Document parse budget', category: 'documents', unit: 'seconds', default: 60, min: 5, max: 900, clampEnv: true,
    env: 'DOCUMENT_TIMEOUT_SECONDS',
    description: 'Time one document step may spend parsing.',
    appliesTo: 'Document steps', ceiling: 'Fifteen minutes.', risk: 'Steps cut off by the platform.', platform: { vercel: 55, note: SERVERLESS_TIME },
  },

  /* ── Media ───────────────────────────────────────────────────────────── */
  {
    key: 'media.max_mb', label: 'Media input', category: 'media', unit: 'mb', default: 100, min: 1, max: 2048, clampEnv: true,
    env: 'MEDIA_MAX_MB',
    description: 'Largest audio, video or image file the media steps take.',
    appliesTo: 'Media steps', ceiling: 'Files are staged on disk and in memory.', risk: 'Memory and disk.',
  },
  {
    key: 'media.max_duration_seconds', label: 'Media duration', category: 'media', unit: 'seconds', default: 7200, min: 10, max: 86_400, clampEnv: true,
    env: 'MEDIA_MAX_DURATION_SECONDS',
    description: 'Longest audio or video accepted.',
    appliesTo: 'Media steps', ceiling: 'One day.', risk: 'Provider cost and job time.',
  },
  {
    key: 'media.inline_max_seconds', label: 'Inline media length', category: 'media', unit: 'seconds', default: 300, min: 0, max: 86_400, clampEnv: true,
    env: 'MEDIA_INLINE_MAX_SECONDS',
    description: 'In automatic mode, longer media runs as a background job instead of inside the step.',
    appliesTo: 'Media steps', ceiling: 'One day.', risk: 'Steps cut off by the platform.',
  },
  {
    key: 'media.timeout_seconds', label: 'Inline media budget', category: 'media', unit: 'seconds', default: 120, min: 5, max: 900, clampEnv: true,
    env: 'MEDIA_TIMEOUT_SECONDS',
    description: 'Time an inline media step may take.',
    appliesTo: 'Media steps', ceiling: 'Fifteen minutes.', risk: 'Steps cut off by the platform.', platform: { vercel: 55, note: SERVERLESS_TIME },
  },
  {
    key: 'media.job_timeout_seconds', label: 'Media job budget', category: 'media', unit: 'seconds', default: 3600, min: 60, max: 86_400, clampEnv: true,
    env: 'MEDIA_JOB_TIMEOUT_SECONDS',
    description: 'Time a background media job may take, all polls included.',
    appliesTo: 'Media jobs', ceiling: 'One day.', risk: 'Long-running jobs.',
  },
  {
    key: 'media.max_image_megapixels', label: 'Image size', category: 'media', unit: 'count', default: 40, min: 1, max: 400, clampEnv: true,
    env: 'MEDIA_MAX_IMAGE_MEGAPIXELS',
    description: 'Largest decoded image, in megapixels.',
    appliesTo: 'Media steps', ceiling: 'Decoded images are held in memory (4 bytes per pixel).', risk: 'Memory.',
  },
  {
    key: 'media.redact_video_max_seconds', label: 'Video redaction length', category: 'media', unit: 'seconds', default: 600, min: 5, max: 14_400, clampEnv: true,
    env: 'MEDIA_VIDEO_REDACT_MAX_SECONDS',
    description: 'Longest video Redact Video accepts.',
    appliesTo: 'Redact Video', ceiling: 'Four hours.', risk: 'CPU time.',
  },
  {
    key: 'media.ffmpeg_timeout_seconds', label: 'FFmpeg command budget', category: 'media', unit: 'seconds', default: 600, min: 5, max: 7200, clampEnv: true,
    env: 'MEDIA_FFMPEG_TIMEOUT_SECONDS',
    description: 'Time one FFmpeg command may take.',
    appliesTo: 'Media steps', ceiling: 'Two hours.', risk: 'CPU time.',
  },

  /* ── Background jobs ─────────────────────────────────────────────────── */
  {
    key: 'jobs.user_job_budget_ms', label: 'Background job time slice', category: 'jobs', unit: 'ms', default: 50_000, min: 2000, max: 800_000,
    env: 'USER_JOB_BUDGET_MS',
    description: 'Time one invocation spends on background jobs (imports, exports, bulk changes) before handing back.',
    appliesTo: 'Background jobs', ceiling: 'About 13 minutes (the longest serverless maxDuration).', risk: 'Invocations cut off by the platform.',
    platform: { vercel: 55_000, note: SERVERLESS_TIME },
  },
  {
    key: 'jobs.user_job_concurrency', label: 'Background jobs at once', category: 'jobs', unit: 'count', default: 2, min: 1, max: 8,
    description: 'Background jobs one invocation runs at the same time.',
    appliesTo: 'Background jobs', ceiling: 'Imports and exports run in memory side by side.', risk: 'Worker memory.',
  },
  {
    key: 'jobs.user_job_result_ttl_hours', label: 'Keep job results for', category: 'jobs', unit: 'hours', default: 168, min: 1, max: 2160,
    env: 'USER_JOB_RESULT_TTL_HOURS',
    description: 'How long finished jobs and their result files (exports) are kept.',
    appliesTo: 'Background jobs', ceiling: '90 days.', risk: 'Storage.',
  },
  {
    key: 'jobs.user_job_inline_wait_ms', label: 'Wait for quick jobs', category: 'jobs', unit: 'ms', default: 1500, min: 0, max: 10_000,
    env: 'USER_JOB_INLINE_WAIT_MS',
    description: 'How long the app waits for a quick job before showing it as running in the background. 0 always runs in the background.',
    appliesTo: 'Background jobs started from the UI', ceiling: 'Ten seconds.', risk: 'Slow buttons.',
  },
  {
    key: 'jobs.user_job_max_result_file_bytes', label: 'Job result file', category: 'jobs', unit: 'bytes', default: 200 * MB, min: 1 * MB, max: 2 * GB,
    description: 'Largest result file (an export) a background job may store.',
    appliesTo: 'Background jobs', ceiling: 'The file is held in memory before it is stored; Supabase Storage refuses files over 50 MiB.', risk: 'Memory; uploads refused by the storage provider.',
  },
  {
    key: 'jobs.cron_tick_concurrency', label: 'Scheduled jobs per tick', category: 'jobs', unit: 'count', default: 4, min: 1, max: 16,
    env: 'CRON_TICK_CONCURRENCY',
    description: 'Scheduled jobs one scheduler tick runs at the same time.',
    appliesTo: 'Scheduler (worker / external)', ceiling: 'Each job holds a database connection.', risk: 'Database pool exhaustion.',
  },
  {
    key: 'jobs.queue_retention_days', label: 'Keep finished queue rows for', category: 'jobs', unit: 'days', default: 7, min: 0.01, max: 365,
    env: 'QUEUE_RETENTION_DAYS',
    description: 'Days finished workflow queue rows are kept for debugging before they are purged.',
    appliesTo: 'Queue cleanup', ceiling: 'One year.', risk: 'Queue table growth.', fractional: true,
  },
  {
    key: 'jobs.log_ship_concurrency', label: 'Log export lanes', category: 'jobs', unit: 'count', default: 4, min: 1, max: 16,
    env: 'LOG_SHIP_CONCURRENCY',
    description: 'Log export destinations shipped at the same time.',
    appliesTo: 'Log export', ceiling: 'Each lane holds a database connection.', risk: 'Database pool exhaustion.',
  },

  /* ── Integrations ────────────────────────────────────────────────────── */
  {
    key: 'integrations.custom_action_max_timeout_ms', label: 'Custom action time', category: 'integrations', unit: 'ms', default: 60_000, min: 100, max: 60_000,
    env: 'CUSTOM_ACTION_MAX_TIMEOUT_MS',
    description: 'Longest one custom action run may take (an action can ask for less).',
    appliesTo: 'Custom actions', ceiling: 'The custom action contract allows at most 60 s.', risk: 'Steps cut off by the platform.',
  },
  {
    key: 'integrations.gateway_job_timeout_ms', label: 'On-premises gateway job', category: 'integrations', unit: 'ms', default: 120_000, min: 5000, max: 300_000,
    env: 'GATEWAY_JOB_TIMEOUT_MS',
    description: 'How long the app waits for an on-premises gateway to answer one request.',
    appliesTo: 'On-premises gateways', ceiling: 'The gateway protocol allows at most 300 s.', risk: 'Requests cut off by the platform.',
  },
  {
    key: 'integrations.http_max_response_bytes', label: 'Integration response size', category: 'integrations', unit: 'bytes', default: 20 * MB, min: 1 * MB, max: 100 * MB,
    description: 'Largest structured (JSON / XML) response an integration reference reads.',
    appliesTo: 'Integration references (REST, SOAP, OData, GraphQL)', ceiling: 'Responses are parsed in memory.', risk: 'Memory.',
  },
  {
    key: 'references.max_rows_ceiling', label: 'Reference row limit ceiling', category: 'integrations', unit: 'rows', default: 50_000, min: 1000, max: 200_000,
    workspace: true,
    description: 'The highest row limit a custom reference (its Row limit, max_rows), an app widget or a report reading one may ask for. References keep 1,000 rows unless their designer raises the limit; a limit above this ceiling reads this many rows.',
    appliesTo: 'Custom references (every caller: app widgets, reports, workflows, forms, agents, MCP, the API)',
    ceiling: 'Every row of a read is held in memory while it is filtered, sorted and shaped, and a widget holds them again to search and aggregate them; 200,000 rows is the most one server process holds comfortably.',
    risk: 'Large reads take longer (paging through the source), use more server memory and count against the source API\'s own rate limits.',
  },
  {
    key: 'references.max_read_bytes', label: 'Reference read size', category: 'integrations', unit: 'bytes', default: 64 * MB, min: 1 * MB, max: 512 * MB,
    workspace: true,
    description: 'Largest total size of the rows one reference read keeps in memory across every page it follows. A read that reaches it stops paging and is marked truncated (a single source response is also capped by Integration response size).',
    appliesTo: 'Custom references that follow pages, app widgets and reports reading them',
    ceiling: 'The rows are held in memory (and parsed objects take several times their JSON size).',
    risk: 'Server memory exhaustion when several large reads run at once.',
  },

  /* ── Packages ────────────────────────────────────────────────────────── */
  {
    key: 'packages.library_max', label: 'Installed packages listed', category: 'packages', unit: 'count', default: 1000, min: 100, max: 1000,
    description: 'Installed packages the library page lists (newest first); search and filters apply to these.',
    appliesTo: 'Settings → Packages → Library', ceiling: 'Read in one database API request (at most 1,000 rows); the list is searched and filtered in the browser.', risk: 'Slow library page.',
  },
  {
    key: 'packages.max_file_bytes', label: 'Package file', category: 'packages', unit: 'bytes', default: 20 * MB, min: 1 * MB, max: 45 * MB,
    description: 'Largest solution package installed or built.',
    appliesTo: 'Packages', ceiling: 'Packages are unpacked in memory and uploaded through a 50 MB body limit.', risk: 'Memory and install time.',
  },
  {
    key: 'packages.max_assets', label: 'Assets per package', category: 'packages', unit: 'count', default: 2000, min: 100, max: 10_000,
    description: 'Assets (forms, workflows, tables, …) one package may carry.',
    appliesTo: 'Packages', ceiling: 'Every asset is planned and installed in one job.', risk: 'Long installs.',
  },

  /* ── Live updates ────────────────────────────────────────────────────── */
  {
    key: 'realtime.max_streams_per_user', label: 'Live connections per person', category: 'realtime', unit: 'count', default: 12, min: 1, max: 100,
    description: 'Live update connections (one per browser tab) one person may hold on one server.',
    appliesTo: 'Live updates (built-in SSE provider)', ceiling: 'Each connection holds a server socket and a database poll.', risk: 'Connection exhaustion.',
  },
  {
    key: 'realtime.max_subscriptions', label: 'Subscriptions per connection', category: 'realtime', unit: 'count', default: 32, min: 1, max: 256,
    description: 'Tables or channels one live connection may subscribe to.',
    appliesTo: 'Live updates (built-in SSE provider)', ceiling: 'Each subscription is checked on every change.', risk: 'CPU per change.',
  },

  /* ── Fixed (reference only) ──────────────────────────────────────────── */
  {
    key: 'platform.proxy_body_mb', label: 'App request body (build time)', category: 'platform', unit: 'mb', default: 50, min: 1, max: 1024,
    env: 'FORM_UPLOAD_MAX_BODY_MB',
    description: 'Largest request body the app proxy accepts (next.config proxyClientMaxBodySize); also caps streamed uploads. Only upload routes, /api/v1, /api/mcp, webhooks and signed-in server actions may use it: every other address is capped at REQUEST_MAX_BODY_MB (default 5).',
    appliesTo: 'Every request', ceiling: 'Bodies are buffered in memory.', risk: 'Memory.',
    fixed: 'Read when the app is built: set FORM_UPLOAD_MAX_BODY_MB (and the reverse proxy\'s body limit) and rebuild.',
    platform: { vercel: 4, note: VERCEL_BODY },
  },
  {
    key: 'platform.server_action_body_mb', label: 'Server action body', category: 'platform', unit: 'mb', default: 50, min: 50, max: 50,
    description: 'Largest body a server action (in-app uploads of logos, files, knowledge) accepts.',
    appliesTo: 'In-app uploads', ceiling: 'Buffered in memory.', risk: 'Memory.',
    fixed: 'Set in next.config.ts (serverActions.bodySizeLimit); changing it needs a rebuild.',
  },
  {
    key: 'platform.storage_file_mb', label: 'Supabase Storage file size', category: 'platform', unit: 'mb', default: 50, min: 50, max: 50,
    description: 'Largest file Supabase Storage accepts (other storage providers have their own limits).',
    appliesTo: 'Storage (Supabase provider)', ceiling: 'Supabase project setting.', risk: 'Uploads above it are refused.',
    fixed: 'A Supabase project setting (supabase/config.toml storage.file_size_limit).',
  },
  {
    key: 'platform.db_max_rows', label: 'Rows per database API request', category: 'platform', unit: 'rows', default: 1000, min: 1000, max: 1000,
    description: 'Rows one database API request returns; larger reads page.',
    appliesTo: 'Every list and report read', ceiling: 'PostgREST max_rows.', risk: 'Larger responses.',
    fixed: 'PostgREST max_rows (Supabase: supabase/config.toml api.max_rows; postgres provider: DB_MAX_ROWS).',
  },
  {
    key: 'data_tables.grid_page_size', label: 'Grid page size', category: 'platform', unit: 'rows', default: 500, min: 500, max: 500,
    description: 'Rows one grid page returns at most.',
    appliesTo: 'Data table grids', ceiling: 'Clamped in the database function.', risk: 'Larger responses.',
    fixed: 'Clamped by data_table_rows_page in the database (migration 20270131140000).',
  },
  {
    key: 'data_tables.grid_group_rows', label: 'Grid groups per query', category: 'platform', unit: 'count', default: 2000, min: 2000, max: 2000,
    description: 'Groups one grouped grid query returns.',
    appliesTo: 'Data table grouping', ceiling: 'The database function allows at most 5,000.', risk: 'Larger responses.',
    fixed: 'Set in lib/grid/grouping.ts and clamped by data_table_row_groups in the database.',
  },
  {
    key: 'packages.form_control_module_bytes', label: 'Form control bundle', category: 'platform', unit: 'bytes', default: 2 * MB, min: 2 * MB, max: 2 * MB,
    description: 'Largest JavaScript bundle of a custom form control.',
    appliesTo: 'Custom form controls', ceiling: 'A database CHECK constraint.', risk: 'Writes above it are refused by the database.',
    fixed: 'Enforced by a database CHECK (migration 20261202000000) and the form control contract.',
  },
  {
    key: 'integrations.custom_action_source_bytes', label: 'Custom action source', category: 'platform', unit: 'bytes', default: 1 * MB, min: 1 * MB, max: 1 * MB,
    description: 'Largest source of a custom action.',
    appliesTo: 'Custom actions', ceiling: 'A database CHECK constraint.', risk: 'Writes above it are refused by the database.',
    fixed: 'Enforced by a database CHECK (migration 20261203000000) and the custom action contract.',
  },
  {
    key: 'uploads.form_draft_bytes', label: 'Saved form draft', category: 'platform', unit: 'bytes', default: 256 * KB, min: 256 * KB, max: 256 * KB,
    description: 'Largest saved draft of a form submission.',
    appliesTo: 'Form drafts', ceiling: 'A database CHECK constraint.', risk: 'Writes above it are refused by the database.',
    fixed: 'Enforced by a database CHECK (migration 20261218000000).',
  },
  {
    key: 'platform.sign_in_lockout', label: 'Sign-in lockout', category: 'platform', unit: 'count', default: 10, min: 10, max: 10,
    description: 'Failed sign-ins before an account is locked (built-in sign-in).',
    appliesTo: 'Built-in sign-in', ceiling: 'Security setting.', risk: 'A higher threshold gives password guessing more attempts.',
    fixed: 'A sign-in setting: Settings → Infrastructure → Sign-in (auth.lockout_threshold / AUTH_LOCKOUT_THRESHOLD), with the session lengths and password rules.',
  },
]

const BY_KEY = new Map(LIMITS.map((def) => [def.key, def]))

export type LimitKey = string

export function getLimitDef(key: string): LimitDef | undefined {
  return BY_KEY.get(key)
}

export function requireLimitDef(key: string): LimitDef {
  const def = BY_KEY.get(key)
  if (!def) throw new Error(`Unknown limit "${key}"`)
  return def
}

export function isConfigurable(def: LimitDef): boolean {
  return !def.fixed
}

/** The environment variable a limit reads: its own, or LIMIT_<KEY>. */
export function limitEnvName(def: LimitDef): string {
  return def.env ?? `LIMIT_${def.key.replace(/\./g, '_').toUpperCase()}`
}

/** Whole numbers only, unless the unit is MB or the limit allows fractions. */
export function isFractional(def: LimitDef): boolean {
  return def.fractional === true || def.unit === 'mb'
}

export const LIMIT_SETTING_PREFIX = 'limits.'
export const LIMIT_KEY_RE = /^[a-z][a-z0-9_]{0,30}\.[a-z][a-z0-9_]{0,62}$/

export function limitSettingKey(key: string): string {
  return `${LIMIT_SETTING_PREFIX}${key}`
}

/** `limits.uploads.x` → `uploads.x`; null when not a limit setting. */
export function limitKeyFromSetting(settingKey: string): string | null {
  return settingKey.startsWith(LIMIT_SETTING_PREFIX) ? settingKey.slice(LIMIT_SETTING_PREFIX.length) : null
}

/** Env var listing pinned keys (comma / space separated, or `*`). */
export const LIMITS_PINNED_ENV = 'LIMITS_PINNED'

const UNIT_LABELS: Record<LimitUnit, string> = {
  bytes: 'bytes', mb: 'MB', count: '', rows: 'rows', cells: 'cells', ms: 'ms', seconds: 's', minutes: 'min', hours: 'h', days: 'days', per_minute: 'per minute', per_hour: 'per hour', per_day: 'per day',
}

export function unitLabel(unit: LimitUnit): string {
  return UNIT_LABELS[unit]
}

/** Human form: "25 MB", "16 MB" (bytes), "8 s" (ms), "50,000 rows". */
export function formatLimitValue(def: Pick<LimitDef, 'unit'>, value: number): string {
  const n = (x: number) => x.toLocaleString('en-US', { maximumFractionDigits: 2 })
  switch (def.unit) {
    case 'bytes':
      if (value >= GB && value % (GB / 4) === 0) return `${n(value / GB)} GB`
      if (value >= MB) return `${n(value / MB)} MB`
      if (value >= KB) return `${n(value / KB)} KB`
      return `${n(value)} bytes`
    case 'mb': return `${n(value)} MB`
    case 'ms':
      if (value >= 3_600_000 && value % 60_000 === 0) return `${n(value / 3_600_000)} h`
      if (value >= 60_000 && value % 1000 === 0) return `${n(value / 60_000)} min`
      if (value >= 1000) return `${n(value / 1000)} s`
      return `${n(value)} ms`
    case 'count': return n(value)
    default: return `${n(value)} ${UNIT_LABELS[def.unit]}`
  }
}
