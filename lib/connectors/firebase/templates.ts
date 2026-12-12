import type { ReferenceRisk, ReferenceTemplate } from '../registry'

/**
 * Firebase actions (the firebase connector's reference templates), grouped by
 * service for the docs page. Executed by lib/connectors/firebase/executor:
 * the original Firestore REST templates against the Firestore documents
 * URL (typed values, unchanged), and /_firebase/<op> actions with plain
 * JSON in and out (lib/connectors/firebase/ops).
 *
 * Conventions:
 *  - project_id defaults to the connector's project; bucket, database URL
 *    and functions region to the connector's settings.
 *  - Plain JSON: documents come back as { id, path, data, createTime,
 *    updateTime } and as flat rows ({ _id, _path, ...fields }); values go in
 *    as plain JSON, with {"$timestamp": "…"}, {"$reference": "users/alice"},
 *    {"$geopoint": {…}} for typed values and {"$serverTimestamp": true},
 *    {"$increment": 1}, {"$arrayUnion": [...]}, {"$arrayRemove": [...]},
 *    {"$delete": true} as write transforms.
 *  - List actions: page_size / page_token; all_pages follows pages (or query
 *    cursors) up to max_pages (default 10, max 50) and 5000 items.
 *  - risk: 'read' | 'write' | 'destructive' (deletes, access changes,
 *    credentials and links that grant access): agents ask a person before a
 *    destructive call.
 */

type Input = ReferenceTemplate['inputs'][number]
type Output = ReferenceTemplate['outputs'][number]

export interface FirebaseTemplateGroup {
  id: string
  title: string
  /** The API(s) to enable for this group. */
  apis: string[]
  /** Least-privilege role(s) for this group. */
  roles: string
  templates: ReferenceTemplate[]
}

const s = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'string', required: false, description, ...extra })
const req = (name: string, description: string, extra: Partial<Input> = {}): Input => s(name, description, { required: true, ...extra })
const num = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'number', required: false, description, ...extra })
const bool = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'boolean', required: false, description, ...extra })
const obj = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'object', required: false, description, ...extra })
const arr = (name: string, description: string, extra: Partial<Input> = {}): Input => ({ name, type: 'array', required: false, description, ...extra })
const o = (name: string, type = 'string'): Output => ({ name, type })

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' }

function t(def: Omit<ReferenceTemplate, 'headers'> & { risk: ReferenceRisk; headers?: Record<string, string> }): ReferenceTemplate {
  return { headers: JSON_HEADERS, ...def }
}
const op = (name: string) => `/_firebase/${name}`

const PROJECT = s('project_id', "Firebase project ID (default: the connector's project)")
const DATABASE = s('database_id', "Firestore database (default: the connector's, usually (default))")
const TRANSACTION = s('transaction', 'Read or write inside this transaction (the id from Begin Transaction)')
const FIELDS = arr('fields', 'Return only these fields (field paths; dots for nested fields), e.g. ["name", "address.city"] (empty = all fields)')
/** Plain JSON values, field sentinels and typed values (lib/connectors/firestore-values.ts, firebase/firestore.ts buildWrite). */
const VALUES_HELP = 'Values are plain JSON (text, numbers, true / false, null, lists, nested objects). Special values, each a one-key object: {"$serverTimestamp": true} (the server time), {"$increment": 1} (add to a number; negative subtracts), {"$maximum": 10} / {"$minimum": 0} (keep the larger / smaller), {"$arrayUnion": ["a"]} (add to a list if missing), {"$arrayRemove": ["a"]} (remove from a list), {"$delete": true} (remove the field; update or merge only), {"$timestamp": "2026-12-01T10:00:00Z"}, {"$reference": "users/alice"}, {"$geopoint": {"latitude": -36.85, "longitude": 174.76}}, {"$bytes": "<base64>"}.'
const WRITES_HELP = 'A list of writes applied in order, all or none (max 500). Each write: {"op": "set" | "update" | "create" | "delete", "path": "collection/document", "data": {...fields}, "merge": true | ["field", "address.city"], "precondition": {"exists": true | false} or {"update_time": "<updateTime from a read>"}}. set replaces the document (with merge: true only the given fields change, with a list only those field paths); update changes only the given fields and fails if the document does not exist (keys may be dotted paths, "address.city"); create fails if it exists; delete needs only path. merge is for set only; precondition is optional (create implies exists: false, update exists: true). ' + VALUES_HELP + ' Example: [{"op": "update", "path": "orders/o1", "data": {"status": "paid", "paidAt": {"$serverTimestamp": true}, "attempts": {"$increment": 1}}}, {"op": "set", "path": "customers/c9", "data": {"lastOrder": "o1", "tags": {"$arrayUnion": ["buyer"]}}, "merge": true}, {"op": "delete", "path": "carts/c9"}]. ISO date-time text becomes a timestamp only with iso_strings_as_timestamps.'
const ISO_TS = bool('iso_strings_as_timestamps', 'Store ISO-8601 date-time text (2026-12-01T10:00:00Z) as Firestore timestamps instead of text; off: use {"$timestamp": "..."} for a timestamp', { defaultValue: 'false' })
const PAGING: Input[] = [
  num('page_size', 'Items per page (default 300 for documents, 1000 for users and files)'),
  s('page_token', 'nextPageToken from the previous page'),
  bool('all_pages', 'Follow pages and return them merged (max_pages, hard cap 50 pages / 5000 items)'),
  num('max_pages', 'With all_pages: most pages to read (default 10, max 50)'),
]
const QUERY: Input[] = [
  req('collection', 'Collection to query: an id (orders) or a path (companies/acme/orders)'),
  bool('collection_group', 'Query every collection with this id at any depth (a collection group query)', { defaultValue: 'false' }),
  s('parent_path', 'Query below this document (companies/acme) instead of the database root'),
  obj('where', 'Filters, all of which must hold: a list [{"field": "status", "op": "==", "value": "open"}, {"field": "total", "op": ">=", "value": 100}], or the shorthand {"status": "open", "region": "amer"} (equality on each). op: ==, !=, <, <=, >, >=, array-contains, array-contains-any, in, not-in (in / not-in / array-contains-any take a list of up to 30 values). OR: {"or": [clause, clause]}; groups nest with {"and": [...]}. "value": null matches missing-or-null with == / !=. field may be a dotted path (address.city) or __name__ (value: a document path). Dates: {"$timestamp": "2026-12-01T00:00:00Z"}; references: {"$reference": "users/alice"}. Example: [{"field": "status", "op": "in", "value": ["open", "pending"]}, {"or": [{"field": "priority", "op": "==", "value": "high"}, {"field": "vip", "op": "==", "value": true}]}]'),
  obj('order_by', 'Sort: "createdAt desc", "status, createdAt desc" (comma-separated, asc by default), one {"field": "createdAt", "direction": "desc"}, {"createdAt": "desc"}, or a list of those (anything else is an error). With an inequality filter (<, >, !=, not-in) Firestore needs that field first; composite sorts may need an index (the error links to create it).'),
  num('limit', 'Most documents to return'),
  s('prefix_field', 'Prefix search: the text field to match (e.g. fullName)'),
  s('prefix', 'Prefix search: documents whose prefix_field starts with this text (case-sensitive)'),
  arr('select', 'Return only these fields, e.g. ["name", "address.city"] (empty = all fields)'),
  arr('start_after', 'Continue after these order_by values, one per order_by field, e.g. ["2026-11-30T00:00:00Z"] (or next_cursor from the previous call)'),
  arr('start_at', 'Start at these order_by values'),
  arr('end_at', 'End at these order_by values'),
  arr('end_before', 'End before these order_by values'),
  obj('query_json', 'The whole query as one object instead of the separate inputs (a separate input that is set wins): {"collection": "orders", "collection_group": false, "where": [{"field": "status", "op": "==", "value": "open"}], "order_by": [{"field": "createdAt", "direction": "desc"}], "limit": 50, "offset": 0, "select": ["status", "total"], "start_after": [...], "end_before": [...]}; where and order_by take the same forms as those inputs'),
]
const DOC_OUT: Output[] = [o('exists', 'boolean'), o('id'), o('path'), o('data', 'object'), o('createTime'), o('updateTime'), o('row', 'object')]
const DOCS_OUT: Output[] = [o('documents', 'array'), o('rows', 'array'), o('count', 'number')]
const WRITE_OUT: Output[] = [o('id'), o('path'), o('update_time'), o('commit_time')]
const USER_OUT: Output[] = [
  o('uid'), o('email'), o('email_verified', 'boolean'), o('phone_number'), o('display_name'), o('photo_url'), o('disabled', 'boolean'),
  o('custom_claims', 'object'), o('providers', 'array'), o('created_at'), o('last_sign_in_at'), o('tokens_valid_after'),
]
const OBJECT_OUT: Output[] = [o('name'), o('bucket'), o('size', 'number'), o('content_type'), o('updated'), o('created'), o('md5_hash'), o('generation'), o('metadata', 'object'), o('gs_uri')]
const BUCKET = s('bucket', "Bucket (default: the connector's Storage bucket)")
const OBJECT = req('object_path', 'File path in the bucket, e.g. users/alice/avatar.png')
const RTDB_URL = s('database_url', "Realtime Database URL (default: the connector's)")
const FN_TARGET: Input[] = [
  s('function_name', 'Function name, e.g. adminListPromoCodes (the URL is built from the region and project)'),
  s('region', "Region (default: the connector's functions region, us-central1)"),
  s('url', 'The full function URL instead (Cloud Run / 2nd gen / Hosting rewrite)'),
  s('auth', "Identity: user (as the connector's Act as setting; the default when it names a user), service_account (OIDC token for IAM-protected functions), id_token, or none"),
  s('as_user', 'Optional: "signed_in" calls as the signed-in person (the app viewer, or the run\'s initiator / task completer), found in Firebase Authentication by verified email; "fixed" calls as the connector\'s Act as uid. Empty: the connector\'s Act as setting. Runs with no person (webhooks, schedules) fail with NO_SIGNED_IN_USER unless the connector falls back to the fixed uid'),
  s('as_uid', 'Optional: another Firebase Auth uid to call as (wins over as_user; only honoured when set by someone who can edit the reference or connector, never from an app viewer, form or agent value; the function sees context.auth.uid and its claims)'),
  s('id_token', 'With auth id_token: a Firebase ID token to send'),
  num('timeout_seconds', 'Longest wait for the function, in seconds (default 70, max 540)'),
]

// ─── Firestore (plain JSON) ──────────────────────────────────────────────

const firestore: ReferenceTemplate[] = [
  t({
    key: 'read_document', name: 'Read Document', risk: 'read', method: 'GET', pathTemplate: op('fs_get'),
    description: 'One Firestore document as plain JSON (data) and as a flat row. missing_ok returns exists: false instead of a 404.',
    inputs: [req('document_path', 'Document path, e.g. users/alice or companies/acme/orders/o1'), FIELDS, bool('missing_ok', 'A missing document is exists: false, not an error', { defaultValue: 'false' }), TRANSACTION, s('read_time', 'Read the document as it was at this time (ISO, within the last hour)'), PROJECT, DATABASE],
    outputs: DOC_OUT,
  }),
  t({
    key: 'read_documents', name: 'Read Many Documents', risk: 'read', method: 'GET', pathTemplate: op('fs_get_many'),
    description: 'Up to 300 documents by path, or by id within one collection, in one call (batchGet), in the order given: for joins and lookups. missing lists the paths that do not exist.',
    inputs: [arr('document_paths', 'Document paths, e.g. ["users/alice", "users/bob"]'), s('collection_path', 'Or: a collection, with document_ids'), arr('document_ids', 'Document ids in collection_path (joins: e.g. the hostId values of a list of classes)'), FIELDS, TRANSACTION, PROJECT, DATABASE],
    outputs: [...DOCS_OUT.slice(0, 2), o('missing', 'array'), o('found_count', 'number'), o('missing_count', 'number')],
  }),
  t({
    key: 'browse_collection', name: 'List Collection Documents', risk: 'read', method: 'GET', pathTemplate: op('fs_list'),
    description: 'Documents of a collection as plain rows, page by page (all_pages follows nextPageToken). For filters use Query Collection.',
    inputs: [req('collection_path', 'Collection path, e.g. users or companies/acme/orders'), s('order_by', 'Order, e.g. createdAt desc'), FIELDS, bool('show_missing', 'Include missing documents that only have subcollections'), ...PAGING, num('max_documents', 'With all_pages: most documents (default and max 5000)'), PROJECT, DATABASE],
    outputs: [...DOCS_OUT, o('nextPageToken'), o('pages', 'number'), o('truncated', 'boolean')],
  }),
  t({
    key: 'query_collection', name: 'Query Collection', risk: 'read', method: 'GET', pathTemplate: op('fs_query'),
    description: 'Filter, sort and limit documents with plain JSON (no typed values), including collection group queries. all_pages follows query cursors; next_cursor continues where a page stopped (pass it as start_after).',
    inputs: [...QUERY, num('page_size', 'With all_pages: documents per request (default 300)'), bool('all_pages', 'Follow cursors and return every page (max_pages, max 5000 documents)'), num('max_pages', 'With all_pages: most requests (default 10, max 50)'), num('max_documents', 'Most documents in all (default and max 5000)'), TRANSACTION, s('read_time', 'Read as of this time (ISO)'), PROJECT, DATABASE],
    outputs: [...DOCS_OUT, o('next_cursor', 'array'), o('truncated', 'boolean'), o('pages', 'number'), o('read_time')],
  }),
  t({
    key: 'aggregate_collection', name: 'Count / Sum / Average Documents', risk: 'read', method: 'GET', pathTemplate: op('fs_aggregate'),
    description: 'Count, sum or average over the documents a query matches without reading them (runAggregationQuery). aggregations: "count", "sum(amount)", or [{"op": "avg", "field": "rating", "alias": "avg_rating"}] (up to 5). Each alias is an output.',
    inputs: [obj('aggregations', 'Aggregations (up to 5): "count", "sum(amount)", "avg(rating)"; a list such as ["count", "sum(total)"] or [{"op": "avg", "field": "rating", "alias": "avg_rating"}], or {"<alias>": "sum(amount)"}; each alias is a key of values (default: count)'), ...QUERY.filter((i) => !['select', 'start_at', 'start_after', 'end_at', 'end_before'].includes(i.name)), TRANSACTION, PROJECT, DATABASE],
    outputs: [o('count', 'number'), o('values', 'object'), o('read_time')],
  }),
  t({
    key: 'list_collection_ids', name: 'List Collections', risk: 'read', method: 'GET', pathTemplate: op('fs_list_collections'),
    description: 'The collection ids at the database root, or the subcollections of a document.',
    inputs: [s('parent_path', 'A document path for its subcollections (empty = top-level collections)'), s('page_token', 'nextPageToken from the previous call'), num('max_pages', 'Most pages to read (default 10)'), PROJECT, DATABASE],
    outputs: [o('collection_ids', 'array'), o('rows', 'array'), o('count', 'number'), o('nextPageToken')],
  }),
  t({
    key: 'set_document', name: 'Set Document', risk: 'write', method: 'POST', pathTemplate: op('fs_set'),
    description: 'Create or overwrite a document with plain JSON data. Without merge the document is REPLACED; merge: true changes only the given fields (merge_fields: only those). Field transforms: {"$serverTimestamp": true}, {"$increment": 1}, {"$arrayUnion": [...]}, {"$arrayRemove": [...]}.',
    inputs: [req('document_path', 'Document path, e.g. users/alice'), obj('data', 'Fields as plain JSON, e.g. {"name": "Ada", "address": {"city": "Auckland"}, "updatedAt": {"$serverTimestamp": true}}. ' + VALUES_HELP, { required: true }), bool('merge', 'Change only the given fields (nested objects merge field by field), keep the rest; off replaces the whole document', { defaultValue: 'false' }), arr('merge_fields', 'Merge only these field paths, e.g. ["status", "address.city"] (others in data are ignored)'), s('current_update_time', 'Optimistic concurrency: fail unless the document was last updated at this time (update_time from a read)'), ISO_TS, PROJECT, DATABASE],
    outputs: WRITE_OUT,
  }),
  t({
    key: 'update_document_fields', name: 'Update Document Fields', risk: 'write', method: 'POST', pathTemplate: op('fs_update'),
    description: 'Change some fields of an existing document (fails if it does not exist). Keys may be dotted paths ("address.city"); {"$delete": true} removes a field; transforms as in Set Document.',
    inputs: [req('document_path', 'Document path, e.g. support_tickets/T123'), obj('data', 'Fields to change; keys may be dotted paths to change one nested field ("address.city": "Auckland"), other fields stay. Example: {"status": "resolved", "resolvedAt": {"$serverTimestamp": true}, "reopenCount": {"$increment": 1}, "draft": {"$delete": true}}. ' + VALUES_HELP, { required: true }), s('current_update_time', 'Optimistic concurrency: fail unless the document was last updated at this time'), ISO_TS, PROJECT, DATABASE],
    outputs: WRITE_OUT,
  }),
  t({
    key: 'add_document', name: 'Add Document', risk: 'write', method: 'POST', pathTemplate: op('fs_add'),
    description: 'Create a new document in a collection with plain JSON data; the id is generated (like add() in the SDKs) unless document_id is given. Fails if the id exists.',
    inputs: [req('collection_path', 'Collection path, e.g. support_tickets'), obj('data', 'Fields as plain JSON, e.g. {"subject": "Help", "status": "open", "createdAt": {"$serverTimestamp": true}}. ' + VALUES_HELP, { required: true }), s('document_id', 'Document id (empty = generated)'), ISO_TS, PROJECT, DATABASE],
    outputs: WRITE_OUT,
  }),
  t({
    key: 'batch_write', name: 'Batch Write', risk: 'destructive', method: 'POST', pathTemplate: op('fs_batch_write'),
    description: 'Up to 500 writes applied atomically (all or none): [{"op": "set" | "update" | "create" | "delete", "path": "users/alice", "data": {...}, "merge": true, "precondition": {"exists": true} | {"update_time": "..."}}]. Destructive because it may delete.',
    inputs: [arr('writes', WRITES_HELP, { required: true }), s('transaction', 'Commit inside this transaction (from Begin Transaction)'), ISO_TS, PROJECT, DATABASE],
    outputs: [o('committed', 'boolean'), o('write_count', 'number'), o('commit_time'), o('results', 'array')],
  }),
  t({
    key: 'begin_transaction', name: 'Begin Transaction', risk: 'read', method: 'POST', pathTemplate: op('fs_begin_transaction'),
    description: 'Start a transaction: pass its id as transaction to reads (they lock what they read) and to Commit Transaction, or Rollback Transaction. Transactions expire after 270 seconds of inactivity.',
    inputs: [bool('read_only', 'A read-only transaction (consistent reads, no locks)', { defaultValue: 'false' }), s('read_time', 'Read-only: read as of this time'), s('retry_transaction', 'Retrying a failed transaction: its id'), PROJECT, DATABASE],
    outputs: [o('transaction'), o('read_only', 'boolean')],
  }),
  t({
    key: 'commit_transaction', name: 'Commit Transaction', risk: 'destructive', method: 'POST', pathTemplate: op('fs_batch_write'),
    description: 'Commit writes inside a transaction started with Begin Transaction: applied only if nothing the transaction read has changed (ABORTED otherwise: start again). Same writes format as Batch Write.',
    inputs: [req('transaction', 'Transaction id from Begin Transaction'), arr('writes', WRITES_HELP + ' May be empty to just release the locks.', { required: true }), ISO_TS, PROJECT, DATABASE],
    outputs: [o('committed', 'boolean'), o('write_count', 'number'), o('commit_time'), o('results', 'array')],
  }),
  t({
    key: 'rollback_transaction', name: 'Rollback Transaction', risk: 'write', method: 'POST', pathTemplate: op('fs_rollback'),
    description: 'Abandon a transaction and release its locks.',
    inputs: [req('transaction', 'Transaction id from Begin Transaction'), PROJECT, DATABASE],
    outputs: [o('rolled_back', 'boolean'), o('transaction')],
  }),
  t({
    key: 'delete_documents', name: 'Delete Documents', risk: 'destructive', method: 'POST', pathTemplate: op('fs_delete_many'),
    description: 'Delete up to 500 documents by path in one atomic commit (subcollections are not deleted).',
    inputs: [arr('document_paths', 'Document paths to delete (max 500), e.g. ["carts/c9", "carts/c10"]', { required: true }), PROJECT, DATABASE],
    outputs: [o('deleted', 'array'), o('count', 'number'), o('commit_time')],
  }),
  t({
    key: 'documents_changed_since', name: 'Documents Changed Since', risk: 'read', method: 'GET', pathTemplate: op('fs_changes_since'),
    description: 'Polling trigger for a scheduled workflow: documents whose timestamp field (updatedAt by default; Firestore cannot filter on its own update time) is after since, or within the last lookback_minutes. Pass next_since back as since next time.',
    inputs: [
      req('collection', 'Collection id or path'), bool('collection_group', 'Every collection with this id at any depth'), s('parent_path', 'Below this document'),
      s('timestamp_field', 'The field the app sets on every write (default updatedAt)', { defaultValue: 'updatedAt' }),
      s('since', 'Only documents changed after this ISO time (e.g. next_since from the previous run)'),
      num('lookback_minutes', 'Without since: look back this many minutes (default 15; use your schedule interval plus a margin)', { defaultValue: '15' }),
      bool('timestamp_is_string', 'The field holds ISO text, not a Firestore timestamp'),
      obj('where', 'Extra filters, as in Query Collection: [{"field": "status", "op": "==", "value": "open"}] or {"status": "open"}'), num('max_documents', 'Most documents (default 1000, max 5000)'), PROJECT, DATABASE,
    ],
    outputs: [...DOCS_OUT, o('changed', 'boolean'), o('since'), o('next_since'), o('checked_at'), o('truncated', 'boolean')],
  }),
]

// ─── Firestore (typed REST, the original actions; unchanged) ─────────────

const firestoreRest: ReferenceTemplate[] = [
  {
    key: 'list_documents',
    risk: 'read',
    name: 'List Documents',
    description: 'List documents in a collection. Values use the Firestore typed encoding (fields.x.stringValue …). Page with page_token = the previous nextPageToken. List Collection Documents returns plain JSON.',
    method: 'GET',
    pathTemplate: '/{{collection_path}}?pageSize={{page_size}}&pageToken={{page_token}}&orderBy={{order_by}}&mask.fieldPaths={{field_mask}}&showMissing={{show_missing}}',
    headers: { Accept: 'application/json' },
    inputs: [
      { name: 'collection_path', type: 'string', required: true, description: 'Collection path, e.g. users or companies/acme/orders' },
      { name: 'page_size', type: 'number', required: false, description: 'Maximum number of documents per page', defaultValue: '100' },
      { name: 'page_token', type: 'string', required: false, description: 'nextPageToken from the previous page' },
      { name: 'order_by', type: 'string', required: false, description: 'Order, e.g. updatedAt desc' },
      { name: 'field_mask', type: 'string', required: false, description: 'Return only this field path (one field)' },
      { name: 'show_missing', type: 'boolean', required: false, description: 'Include missing documents that have subcollections' },
    ],
    outputs: [
      { name: 'documents', type: 'array' },
      { name: 'nextPageToken', type: 'string' },
    ],
  },
  {
    key: 'get_document',
    risk: 'read',
    name: 'Get Document',
    description: 'Fetch a single Firestore document by full document path (typed values; Read Document returns plain JSON)',
    method: 'GET',
    pathTemplate: '/{{document_path}}?mask.fieldPaths={{field_mask}}',
    headers: { Accept: 'application/json' },
    inputs: [
      { name: 'document_path', type: 'string', required: true, description: 'Document path, e.g. users/alice or companies/acme/orders/ord_1' },
      { name: 'field_mask', type: 'string', required: false, description: 'Return only this field path (one field)' },
    ],
    outputs: [
      { name: 'name', type: 'string' },
      { name: 'fields', type: 'object' },
      { name: 'createTime', type: 'string' },
      { name: 'updateTime', type: 'string' },
    ],
  },
  {
    key: 'create_document',
    risk: 'write',
    name: 'Create Document',
    description: 'Create a document in a collection. document_json is a Firestore document: {"fields": {"name": {"stringValue": "Ada"}, "age": {"integerValue": "36"}}}. Fails with 409 if document_id exists. Add Document takes plain JSON.',
    method: 'POST',
    pathTemplate: '/{{collection_path}}?documentId={{document_id}}',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    bodyTemplate: '{{document_json}}',
    inputs: [
      { name: 'collection_path', type: 'string', required: true, description: 'Collection path to create into' },
      { name: 'document_id', type: 'string', required: false, description: 'Document ID (empty = generated)' },
      { name: 'document_json', type: 'object', required: true, description: 'Firestore REST document with typed values: {"fields": {"name": {"stringValue": "Ada"}, "age": {"integerValue": "36"}, "score": {"doubleValue": 9.5}, "active": {"booleanValue": true}, "joined": {"timestampValue": "2026-12-01T10:00:00Z"}, "tags": {"arrayValue": {"values": [{"stringValue": "a"}]}}, "address": {"mapValue": {"fields": {"city": {"stringValue": "Auckland"}}}}, "manager": {"referenceValue": "projects/<p>/databases/(default)/documents/users/bob"}, "note": {"nullValue": null}}}. Add Document takes plain JSON instead' },
    ],
    outputs: [
      { name: 'name', type: 'string' },
      { name: 'fields', type: 'object' },
      { name: 'createTime', type: 'string' },
    ],
  },
  {
    key: 'update_document',
    risk: 'write',
    name: 'Update Document',
    description: 'Patch a document. Without update_mask the whole document is REPLACED (fields you do not send are removed); set update_mask to change one field only. Creates the document when it does not exist unless current_document_exists is true. Update Document Fields takes plain JSON.',
    method: 'PATCH',
    pathTemplate: '/{{document_path}}?updateMask.fieldPaths={{update_mask}}&currentDocument.exists={{current_document_exists}}&currentDocument.updateTime={{current_update_time}}',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    bodyTemplate: '{{document_json}}',
    inputs: [
      { name: 'document_path', type: 'string', required: true, description: 'Document path to update' },
      { name: 'document_json', type: 'object', required: true, description: 'Firestore REST document with typed values: {"fields": {"status": {"stringValue": "done"}, "count": {"integerValue": "3"}, "paid": {"booleanValue": true}, "at": {"timestampValue": "2026-12-01T10:00:00Z"}, "tags": {"arrayValue": {"values": [{"stringValue": "a"}]}}, "address": {"mapValue": {"fields": {"city": {"stringValue": "Auckland"}}}}}}. Update Document Fields takes plain JSON instead' },
      { name: 'update_mask', type: 'string', required: false, description: 'The one field path to update, e.g. status or address.city (others are left untouched; empty = replace the whole document)' },
      { name: 'current_document_exists', type: 'boolean', required: false, description: 'true: fail if the document does not exist; false: fail if it does' },
      { name: 'current_update_time', type: 'string', required: false, description: 'Optimistic concurrency: fail unless the document was last updated at this time (updateTime from a read)' },
    ],
    outputs: [
      { name: 'name', type: 'string' },
      { name: 'fields', type: 'object' },
      { name: 'updateTime', type: 'string' },
    ],
  },
  {
    key: 'delete_document',
    risk: 'destructive',
    name: 'Delete Document',
    description: 'Delete a Firestore document by path (subcollections are not deleted)',
    method: 'DELETE',
    pathTemplate: '/{{document_path}}?currentDocument.exists={{current_document_exists}}',
    headers: { Accept: 'application/json' },
    inputs: [
      { name: 'document_path', type: 'string', required: true, description: 'Document path to delete' },
      { name: 'current_document_exists', type: 'boolean', required: false, description: 'true: fail (404) if the document does not exist' },
    ],
    outputs: [],
  },
  {
    key: 'run_query',
    risk: 'read',
    name: 'Run Query',
    description: 'Run a structured query on top-level collections. The response is an array of {document, readTime} items. Page with structuredQuery.limit plus startAt/offset. Query Collection takes plain JSON and pages for you.',
    method: 'POST',
    pathTemplate: ':runQuery',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    bodyTemplate: '{{query_json}}',
    inputs: [
      { name: 'query_json', type: 'object', required: true, description: 'Body with a REST structuredQuery (typed values), e.g. {"structuredQuery": {"from": [{"collectionId": "users"}], "where": {"fieldFilter": {"field": {"fieldPath": "status"}, "op": "EQUAL", "value": {"stringValue": "active"}}}, "orderBy": [{"field": {"fieldPath": "createdAt"}, "direction": "DESCENDING"}], "limit": 50}}. Query Collection takes plain JSON instead' },
    ],
    outputs: [],
  },
  {
    key: 'run_query_in_document',
    risk: 'read',
    name: 'Run Query (subcollection)',
    description: 'Run a structured query on the subcollections of a document (e.g. parent_path companies/acme, from orders)',
    method: 'POST',
    pathTemplate: '/{{parent_path}}:runQuery',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    bodyTemplate: '{{query_json}}',
    inputs: [
      { name: 'parent_path', type: 'string', required: true, description: 'Parent document path, e.g. companies/acme' },
      { name: 'query_json', type: 'object', required: true, description: 'Body with a REST structuredQuery over a subcollection of parent_path, e.g. {"structuredQuery": {"from": [{"collectionId": "orders"}], "where": {"fieldFilter": {"field": {"fieldPath": "status"}, "op": "EQUAL", "value": {"stringValue": "open"}}}, "limit": 50}}' },
    ],
    outputs: [],
  },
]

// ─── Authentication ──────────────────────────────────────────────────────

const auth: ReferenceTemplate[] = [
  t({
    key: 'get_user', name: 'Get User', risk: 'read', method: 'GET', pathTemplate: op('auth_get_user'),
    description: 'A Firebase Authentication user by uid, email or phone number: profile, disabled, custom claims, sign-in providers and times.',
    inputs: [s('uid', 'User uid'), s('email', 'Or: email address'), s('phone_number', 'Or: phone number in E.164 form (+14155550123)'), bool('missing_ok', 'No match is found: false, not an error', { defaultValue: 'false' }), PROJECT],
    outputs: [o('found', 'boolean'), ...USER_OUT],
  }),
  t({
    key: 'get_users', name: 'Get Users', risk: 'read', method: 'GET', pathTemplate: op('auth_get_users'),
    description: 'Up to 100 users by uid and / or email in one call; not_found lists the identifiers with no user.',
    inputs: [arr('uids', 'User uids'), arr('emails', 'Email addresses'), PROJECT],
    outputs: [o('users', 'array'), o('count', 'number'), o('not_found', 'array')],
  }),
  t({
    key: 'list_users', name: 'List Users', risk: 'read', method: 'GET', pathTemplate: op('auth_list_users'),
    description: 'Firebase Authentication users, up to 1000 per page (all_pages follows nextPageToken up to 5000).',
    inputs: [...PAGING, PROJECT],
    outputs: [o('users', 'array'), o('count', 'number'), o('nextPageToken'), o('pages', 'number'), o('truncated', 'boolean')],
  }),
  t({
    key: 'create_user', name: 'Create User', risk: 'write', method: 'POST', pathTemplate: op('auth_create_user'),
    description: 'Create a Firebase Authentication user (email and / or phone, optional password, display name, custom claims). Fails if the email, phone or uid is taken.',
    inputs: [
      s('email', 'Email address'), s('password', 'Password (at least 6 characters; empty = the user signs in another way)'), s('display_name', 'Display name'),
      s('phone_number', 'Phone number in E.164 form'), s('photo_url', 'Photo URL'), bool('email_verified', 'Mark the email as verified'), bool('disabled', 'Create the user disabled'),
      s('uid', 'uid to use (empty = generated)'), obj('custom_claims', 'Custom claims, e.g. {"role": "host"} (max 1000 bytes)'), PROJECT,
    ],
    outputs: USER_OUT,
  }),
  t({
    key: 'update_user', name: 'Update User', risk: 'destructive', method: 'POST', pathTemplate: op('auth_update_user'),
    description: 'Change a user\'s email, password, display name, phone, photo, email_verified or disabled. Destructive because email and password changes alter how the person signs in. "__delete__" clears display_name / photo_url.',
    inputs: [
      req('uid', 'User uid'), s('email', 'New email'), s('password', 'New password (min 6 characters)'), s('display_name', 'New display name ("__delete__" clears it)'),
      s('phone_number', 'New phone number (E.164)'), bool('remove_phone_number', 'Remove the phone number'), s('photo_url', 'New photo URL ("__delete__" clears it)'),
      bool('email_verified', 'Email verified'), bool('disabled', 'Disabled'), PROJECT,
    ],
    outputs: USER_OUT,
  }),
  t({
    key: 'disable_user', name: 'Disable User', risk: 'destructive', method: 'POST', pathTemplate: op('auth_disable_user'),
    description: 'Disable a user: they cannot sign in or refresh their session (existing ID tokens last up to an hour; Revoke Refresh Tokens too to end sessions now).',
    inputs: [req('uid', 'User uid'), PROJECT],
    outputs: USER_OUT,
  }),
  t({
    key: 'enable_user', name: 'Enable User', risk: 'destructive', method: 'POST', pathTemplate: op('auth_enable_user'),
    description: 'Enable a disabled user so they can sign in again.',
    inputs: [req('uid', 'User uid'), PROJECT],
    outputs: USER_OUT,
  }),
  t({
    key: 'delete_user', name: 'Delete User', risk: 'destructive', method: 'POST', pathTemplate: op('auth_delete_user'),
    description: 'Delete a Firebase Authentication user permanently (their Firestore documents are not touched).',
    inputs: [req('uid', 'User uid'), PROJECT],
    outputs: [o('uid'), o('deleted', 'boolean')],
  }),
  t({
    key: 'delete_users', name: 'Delete Users', risk: 'destructive', method: 'POST', pathTemplate: op('auth_delete_users'),
    description: 'Delete up to 1000 users by uid in one call; errors lists the ones that failed.',
    inputs: [arr('uids', 'User uids', { required: true }), PROJECT],
    outputs: [o('requested', 'number'), o('deleted_count', 'number'), o('errors', 'array')],
  }),
  t({
    key: 'set_custom_claims', name: 'Set Custom Claims', risk: 'destructive', method: 'POST', pathTemplate: op('auth_set_claims'),
    description: 'Set a user\'s custom claims (e.g. {"admin": true}): they appear in the user\'s ID token after it refreshes (up to an hour). merge keeps existing claims (null removes one); otherwise the claims are replaced. Destructive: claims usually grant access.',
    inputs: [req('uid', 'User uid'), obj('custom_claims', 'Claims, e.g. {"admin": true, "region": "AMER"} (max 1000 bytes; {} clears them)', { required: true }), bool('merge', 'Merge with the existing claims', { defaultValue: 'false' }), PROJECT],
    outputs: USER_OUT,
  }),
  t({
    key: 'revoke_refresh_tokens', name: 'Revoke Refresh Tokens', risk: 'destructive', method: 'POST', pathTemplate: op('auth_revoke_tokens'),
    description: 'Sign a user out everywhere: their refresh tokens stop working now (ID tokens already issued expire within an hour; Verify ID Token with check_revoked rejects them at once).',
    inputs: [req('uid', 'User uid'), PROJECT],
    outputs: [o('uid'), o('revoked', 'boolean'), o('tokens_valid_after')],
  }),
  t({
    key: 'generate_email_link', name: 'Generate Email Action Link', risk: 'destructive', method: 'POST', pathTemplate: op('auth_email_link'),
    description: 'A password reset, email verification or email sign-in link for a user, to send in your own email (Firebase does not send it). The link is a credential: it is masked in the call log.',
    inputs: [
      req('email', 'The user\'s email'), s('link_type', 'password_reset, email_verification, sign_in or verify_and_change_email', { defaultValue: 'password_reset' }),
      s('continue_url', 'Where the user lands after the action (required for sign_in)'), bool('handle_in_app', 'Open the link in the mobile / web app'),
      s('new_email', 'verify_and_change_email: the new address'), s('link_domain', 'Custom Hosting link domain'), PROJECT,
    ],
    outputs: [o('link'), o('email'), o('link_type')],
  }),
  t({
    key: 'verify_id_token', name: 'Verify ID Token', risk: 'read', method: 'GET', pathTemplate: op('auth_verify_id_token'),
    description: 'Check a Firebase ID token from a signed-in app (signature, project, expiry) and return its uid, email and custom claims; check_revoked also rejects tokens of disabled users and revoked sessions. For single sign-on and API calls from Firebase apps.',
    inputs: [req('id_token', 'The ID token (with or without "Bearer ")'), bool('check_revoked', 'Also check the user still exists, is enabled and was not signed out', { defaultValue: 'false' }), PROJECT],
    outputs: [o('valid', 'boolean'), o('uid'), o('email'), o('email_verified', 'boolean'), o('name'), o('sign_in_provider'), o('auth_time', 'number'), o('exp', 'number'), o('custom_claims', 'object')],
  }),
  t({
    key: 'create_custom_token', name: 'Create Custom Token', risk: 'destructive', method: 'POST', pathTemplate: op('auth_custom_token'),
    description: 'A custom token an app exchanges with signInWithCustomToken to sign in as uid (valid one hour), signed with the service account key. A credential: masked in the call log.',
    inputs: [req('uid', 'uid to sign in as'), obj('developer_claims', 'Extra claims put in the user\'s ID token, e.g. {"via": "usertasks"}')],
    outputs: [o('custom_token'), o('uid'), o('expires_in_seconds', 'number')],
  }),
]

// ─── Cloud Storage ───────────────────────────────────────────────────────

const storage: ReferenceTemplate[] = [
  t({
    key: 'list_files', name: 'List Files', risk: 'read', method: 'GET', pathTemplate: op('st_list'),
    description: 'Files in the bucket under a prefix (folders_only lists the sub-folders at that level). Each file: name, size, content type, updated time, custom metadata.',
    inputs: [s('prefix', 'Folder prefix, e.g. users/alice/ (empty = whole bucket)'), bool('folders_only', 'Group by "/" and return folders separately'), s('match_glob', 'Glob filter, e.g. **/*.png'), BUCKET, ...PAGING],
    outputs: [o('objects', 'array'), o('rows', 'array'), o('folders', 'array'), o('count', 'number'), o('nextPageToken'), o('truncated', 'boolean')],
  }),
  t({
    key: 'get_file_metadata', name: 'Get File Metadata', risk: 'read', method: 'GET', pathTemplate: op('st_get_metadata'),
    description: 'A file\'s size, content type, times, hash and custom metadata. missing_ok returns exists: false instead of a 404.',
    inputs: [OBJECT, bool('missing_ok', 'A missing file is exists: false, not an error'), BUCKET],
    outputs: [o('exists', 'boolean'), ...OBJECT_OUT, o('has_download_token', 'boolean')],
  }),
  t({
    key: 'update_file_metadata', name: 'Update File Metadata', risk: 'write', method: 'POST', pathTemplate: op('st_update_metadata'),
    description: 'Change a file\'s custom metadata (null removes a key), content type or cache control.',
    inputs: [OBJECT, obj('metadata', 'Custom metadata, e.g. {"reviewed": "true"}'), s('content_type', 'New content type'), s('cache_control', 'Cache-Control, e.g. public, max-age=3600'), BUCKET],
    outputs: OBJECT_OUT,
  }),
  t({
    key: 'download_file', name: 'Download File', risk: 'read', method: 'GET', pathTemplate: op('st_download'),
    description: 'Download a file (up to 50 MB) as a workflow file, ready for documents, emails and other connectors. as_text returns small text files inline instead.',
    inputs: [OBJECT, s('file_name', 'Name for the workflow file (default: the file\'s name)'), bool('as_text', 'Return the content as text (files up to 5 MB)'), BUCKET],
    outputs: [o('file', 'object'), o('name'), o('content_type'), o('size', 'number'), o('text')],
  }),
  t({
    key: 'upload_file', name: 'Upload File', risk: 'write', method: 'POST', pathTemplate: op('st_upload'),
    description: 'Upload a workflow file (form attachment, generated document, downloaded file), base64 or text to the bucket (up to 50 MB). create_download_url adds a Firebase download token and returns its URL; if_not_exists refuses to overwrite.',
    inputs: [
      OBJECT, obj('file', 'A workflow file (from a form, a document step or another connector)'), s('content_base64', 'Or: the content as base64'), s('content_text', 'Or: the content as text'),
      s('content_type', 'Content type (default: the file\'s, else application/octet-stream)'), obj('metadata', 'Custom metadata, e.g. {"uploadedBy": "usertasks"}'), s('cache_control', 'Cache-Control header'),
      num('resize_max_width', 'Images: shrink to at most this width in pixels (never enlarged)'), num('resize_max_height', 'Images: shrink to at most this height in pixels'),
      num('jpeg_quality', 'Images: re-encode as JPEG at this quality (1-100; default 82 when resizing a JPEG)'),
      bool('create_download_url', 'Also create a Firebase download URL (anyone with the link can read the file)'), bool('if_not_exists', 'Fail if the file already exists'), BUCKET,
    ],
    outputs: [...OBJECT_OUT, o('download_url')],
  }),
  t({
    key: 'delete_file', name: 'Delete File', risk: 'destructive', method: 'DELETE', pathTemplate: op('st_delete'),
    description: 'Delete a file from the bucket. missing_ok treats a missing file as done.',
    inputs: [OBJECT, bool('missing_ok', 'A missing file is not an error'), BUCKET],
    outputs: [o('deleted', 'boolean'), o('name'), o('bucket')],
  }),
  t({
    key: 'copy_file', name: 'Copy File', risk: 'write', method: 'POST', pathTemplate: op('st_copy'),
    description: 'Copy a file to another path (or bucket); large files are copied in steps.',
    inputs: [OBJECT, req('destination_path', 'New file path'), s('destination_bucket', 'Destination bucket (default: the same bucket)'), BUCKET],
    outputs: [...OBJECT_OUT, o('source')],
  }),
  t({
    key: 'move_file', name: 'Move File', risk: 'destructive', method: 'POST', pathTemplate: op('st_move'),
    description: 'Move (rename) a file: copy to the new path, then delete the original.',
    inputs: [OBJECT, req('destination_path', 'New file path'), s('destination_bucket', 'Destination bucket (default: the same bucket)'), BUCKET],
    outputs: [...OBJECT_OUT, o('source'), o('moved', 'boolean')],
  }),
  t({
    key: 'create_signed_url', name: 'Create Signed URL', risk: 'destructive', method: 'POST', pathTemplate: op('st_signed_url'),
    description: 'A time-limited V4 signed URL anyone can use to download (GET) or upload (PUT) one file without signing in, signed with the service account key (max 7 days). Grants access, so agents ask first.',
    inputs: [OBJECT, s('method', 'GET (download) or PUT (upload)', { defaultValue: 'GET' }), num('expires_in_seconds', 'Lifetime in seconds (default 900, max 604800 = 7 days)', { defaultValue: '900' }), s('content_type', 'PUT: the Content-Type the uploader must send'), s('download_file_name', 'GET: download under this file name'), BUCKET],
    outputs: [o('url'), o('method'), o('expires_at')],
  }),
  t({
    key: 'get_download_url', name: 'Get Download URL', risk: 'destructive', method: 'POST', pathTemplate: op('st_download_url'),
    description: 'The Firebase download URL for a file (what getDownloadURL() returns in the apps), creating a download token if the file has none. Anyone with the URL can read the file until the token is revoked.',
    inputs: [OBJECT, BUCKET],
    outputs: [o('download_url'), o('token_created', 'boolean')],
  }),
  t({
    key: 'set_file_public', name: 'Make File Public / Private', risk: 'destructive', method: 'POST', pathTemplate: op('st_set_public'),
    description: 'Give everyone read access to a file (public: true) or remove it (public: false) with an object ACL. Buckets with uniform bucket-level access do not allow this: use Get Download URL or Create Signed URL.',
    inputs: [OBJECT, bool('public', 'true: public, false: private', { defaultValue: 'true' }), BUCKET],
    outputs: [o('public', 'boolean'), o('changed', 'boolean'), o('public_url')],
  }),
]

// ─── Realtime Database ───────────────────────────────────────────────────

const RTDB_QUERY: Input[] = [
  s('order_by', 'Order by a child key (e.g. createdAt), $key, $value or $priority (needed for the filters below; add ".indexOn" in the rules)'),
  s('equal_to', 'Only children whose order_by value equals this'),
  s('start_at', 'Children from this order_by value'),
  s('start_after', 'Children after this order_by value'),
  s('end_at', 'Children up to this order_by value'),
  s('end_before', 'Children before this order_by value'),
  num('limit_to_first', 'First N children'),
  num('limit_to_last', 'Last N children'),
]

const rtdb: ReferenceTemplate[] = [
  t({
    key: 'rtdb_get', name: 'Read Database Path', risk: 'read', method: 'GET', pathTemplate: op('rtdb_get'),
    description: 'The value at a Realtime Database path (as JSON, plus rows for an object of children). shallow returns only the child keys; with_etag returns the ETag for a conditional write.',
    inputs: [s('path', 'Path, e.g. users/alice (empty = root)'), bool('shallow', 'Only the child keys (true for each)'), bool('with_etag', 'Return the ETag (for if_match on Set)'), RTDB_URL],
    outputs: [o('exists', 'boolean'), o('value', 'object'), o('rows', 'array'), o('etag'), o('path')],
  }),
  t({
    key: 'rtdb_query', name: 'Query Database', risk: 'read', method: 'GET', pathTemplate: op('rtdb_query'),
    description: 'Children of a path filtered and limited by orderBy / equalTo / startAt / endAt / limitToFirst / limitToLast; rows has one row per child ({ _key, ...value }).',
    inputs: [req('path', 'Path of the list, e.g. messages'), ...RTDB_QUERY, RTDB_URL],
    outputs: [o('exists', 'boolean'), o('value', 'object'), o('rows', 'array'), o('path')],
  }),
  t({
    key: 'rtdb_set', name: 'Set Database Value', risk: 'write', method: 'POST', pathTemplate: op('rtdb_set'),
    description: 'Write (replace) the value at a path. {".sv": "timestamp"} stores the server time. if_match writes only if the value is unchanged since a read with with_etag.',
    inputs: [req('path', 'Path, e.g. settings/maintenance'), obj('value', 'The value: an object, text, number, true / false or null', { required: true }), s('if_match', 'ETag from Read Database Path (with_etag)'), bool('confirm_root', 'Allow replacing the whole database (empty path)'), RTDB_URL],
    outputs: [o('path'), o('written', 'boolean')],
  }),
  t({
    key: 'rtdb_update', name: 'Update Database Children', risk: 'write', method: 'POST', pathTemplate: op('rtdb_update'),
    description: 'Change some children of a path, leaving the others (a multi-path update: keys may be paths like "a/b"; null deletes that child).',
    inputs: [s('path', 'Parent path (empty = root)'), obj('value', 'Children to change, e.g. {"status": "done", "meta/updatedAt": {".sv": "timestamp"}}', { required: true }), RTDB_URL],
    outputs: [o('path'), o('written', 'boolean')],
  }),
  t({
    key: 'rtdb_push', name: 'Push to Database List', risk: 'write', method: 'POST', pathTemplate: op('rtdb_push'),
    description: 'Add a child with a generated, time-ordered key under a path (like push() in the SDKs).',
    inputs: [req('path', 'List path, e.g. messages/room1'), obj('value', 'The new child\'s value', { required: true }), RTDB_URL],
    outputs: [o('key'), o('path')],
  }),
  t({
    key: 'rtdb_delete', name: 'Delete Database Path', risk: 'destructive', method: 'DELETE', pathTemplate: op('rtdb_delete'),
    description: 'Delete the value at a path and everything under it (the root cannot be deleted here).',
    inputs: [req('path', 'Path to delete'), s('if_match', 'ETag: delete only if unchanged'), RTDB_URL],
    outputs: [o('path'), o('deleted', 'boolean')],
  }),
]

// ─── Cloud Messaging ─────────────────────────────────────────────────────

const MESSAGE: Input[] = [
  s('title', 'Notification title'),
  s('body', 'Notification text'),
  s('image_url', 'Notification image URL (https)'),
  obj('data', 'Data payload for the app, e.g. {"screen": "booking", "bookingId": "B1"} (values are sent as text)'),
  s('click_action_url', 'Web: the page opened when the notification is clicked'),
  obj('android_json', 'Android overrides (AndroidConfig), e.g. {"priority": "high", "notification": {"channel_id": "bookings"}}'),
  obj('apns_json', 'iOS overrides (ApnsConfig), e.g. {"payload": {"aps": {"sound": "default", "badge": 1}}}'),
  obj('webpush_json', 'Web push overrides (WebpushConfig)'),
  s('analytics_label', 'Label for FCM delivery reports'),
  bool('dry_run', 'Validate only: nothing is delivered', { defaultValue: 'false' }),
]

const messaging: ReferenceTemplate[] = [
  t({
    key: 'send_message', name: 'Send Push Notification', risk: 'write', method: 'POST', pathTemplate: op('fcm_send'),
    description: 'Send a push notification and / or data message to one device token, a topic, or a topic condition ("\'news\' in topics && \'ios\' in topics"). dry_run validates without delivering.',
    inputs: [s('token', 'Device registration token'), s('topic', 'Or: topic name'), s('condition', 'Or: topic condition'), ...MESSAGE, PROJECT],
    outputs: [o('message_id'), o('dry_run', 'boolean')],
  }),
  t({
    key: 'send_to_devices', name: 'Send Push to Many Devices', risk: 'write', method: 'POST', pathTemplate: op('fcm_send_each'),
    description: 'Send the same message to up to 500 device tokens. unregistered_tokens lists tokens to remove from your records (app uninstalled or token rotated).',
    inputs: [arr('tokens', 'Device registration tokens (max 500)', { required: true }), ...MESSAGE, PROJECT],
    outputs: [o('success_count', 'number'), o('failure_count', 'number'), o('unregistered_tokens', 'array'), o('results', 'array'), o('dry_run', 'boolean')],
  }),
  t({
    key: 'subscribe_to_topic', name: 'Subscribe Devices to Topic', risk: 'write', method: 'POST', pathTemplate: op('fcm_subscribe'),
    description: 'Subscribe up to 1000 device tokens to a topic.',
    inputs: [req('topic', 'Topic name, e.g. promotions-amer'), arr('tokens', 'Device registration tokens (max 1000)', { required: true })],
    outputs: [o('topic'), o('success_count', 'number'), o('failure_count', 'number'), o('errors', 'array')],
  }),
  t({
    key: 'unsubscribe_from_topic', name: 'Unsubscribe Devices from Topic', risk: 'write', method: 'POST', pathTemplate: op('fcm_unsubscribe'),
    description: 'Unsubscribe up to 1000 device tokens from a topic.',
    inputs: [req('topic', 'Topic name'), arr('tokens', 'Device registration tokens (max 1000)', { required: true })],
    outputs: [o('topic'), o('success_count', 'number'), o('failure_count', 'number'), o('errors', 'array')],
  }),
]

// ─── Cloud Functions ─────────────────────────────────────────────────────

const functions: ReferenceTemplate[] = [
  t({
    key: 'call_function', name: 'Call Callable Function', risk: 'destructive', method: 'POST', pathTemplate: op('fn_call'),
    description: 'Call an onCall (callable) Cloud Function with data and return its result. auth "user" calls as a Firebase user (the connector\'s Act as setting: a fixed uid or the signed-in person; as_user / as_uid override it; as_user in the result says which) so functions that check context.auth or an admin claim work; "service_account" sends an OIDC token. Treated as destructive (agents ask first): a function can do anything.',
    inputs: [...FN_TARGET, obj('data', 'The data argument, e.g. {"code": "SPRING25"}'), bool('errors_as_result', 'A function error (HttpsError) is returned as ok: false with error_status / error_code / error_details instead of failing the step, so the workflow or app rule can branch on it'), s('app_check_token', 'App Check token, if the function enforces App Check')],
    outputs: [o('ok', 'boolean'), o('result', 'object'), o('error_status'), o('error_code'), o('error_text'), o('error_details', 'object'), o('auth'), o('as_uid'), o('as_user')],
  }),
  t({
    key: 'call_function_read', name: 'Call Callable Function (Read)', risk: 'read', method: 'GET', pathTemplate: op('fn_call_read'),
    description: 'Call a callable Cloud Function that ONLY READS (e.g. adminListGiftCards), so reports, tables and lookups may use it. Use Call Callable Function for anything that changes data.',
    inputs: [...FN_TARGET, obj('data', 'The data argument'), bool('errors_as_result', 'Return a function error as ok: false instead of failing')],
    outputs: [o('ok', 'boolean'), o('result', 'object'), o('error_status'), o('error_code'), o('error_text'), o('error_details', 'object'), o('auth'), o('as_uid'), o('as_user')],
  }),
  t({
    key: 'call_http_function', name: 'Call HTTP Function', risk: 'destructive', method: 'POST', pathTemplate: op('fn_http'),
    description: 'Call an HTTP (onRequest) Cloud Function with any method, path, query, headers and body; JSON answers are parsed. Treated as destructive (agents ask first).',
    inputs: [
      ...FN_TARGET, s('method', 'GET, POST, PUT, PATCH or DELETE', { defaultValue: 'POST' }), s('path', 'Extra path after the function URL, e.g. v1/report'),
      obj('query_json', 'Query parameters'), obj('headers_json', 'Extra headers (not Authorization)'), obj('body_json', 'JSON body'), s('body_text', 'Or: a text body'),
    ],
    outputs: [o('status_code', 'number'), o('body', 'object'), o('content_type'), o('auth'), o('as_uid'), o('as_user')],
  }),
]

// ─── Remote Config ───────────────────────────────────────────────────────

const remoteConfig: ReferenceTemplate[] = [
  t({
    key: 'get_remote_config', name: 'Get Remote Config Template', risk: 'read', method: 'GET', pathTemplate: op('rc_get'),
    description: 'The published Remote Config template (or an older version), its etag (needed to publish) and its parameters as plain key: default value.',
    inputs: [num('version_number', 'An older version (empty = the published one)'), PROJECT],
    outputs: [o('template', 'object'), o('etag'), o('version', 'object'), o('parameters', 'object')],
  }),
  t({
    key: 'set_remote_config_parameter', name: 'Set Remote Config Parameter', risk: 'write', method: 'POST', pathTemplate: op('rc_set_parameter'),
    description: 'Change one parameter\'s default value (or remove it) and publish: reads the template, changes it and publishes with its etag (retried once if someone published meanwhile). Roll back with Rollback Remote Config.',
    inputs: [req('key', 'Parameter key, e.g. maintenance_mode'), s('value', 'New default value (text; objects are stored as JSON)'), s('value_type', 'STRING, BOOLEAN, NUMBER or JSON'), s('description', 'Parameter description'), bool('remove', 'Remove the parameter'), bool('validate_only', 'Check only: nothing is published'), PROJECT],
    outputs: [o('key'), o('before'), o('after'), o('removed', 'boolean'), o('version', 'object'), o('etag')],
  }),
  t({
    key: 'publish_remote_config', name: 'Publish Remote Config Template', risk: 'destructive', method: 'POST', pathTemplate: op('rc_publish'),
    description: 'Publish a whole Remote Config template (replaces conditions and parameters). etag from Get Remote Config Template makes it fail if someone published since; validate_only checks without publishing.',
    inputs: [obj('template_json', 'The whole template (from Get Remote Config Template, changed)', { required: true }), s('etag', 'etag from Get Remote Config Template'), bool('force', 'Publish without an etag, overwriting any newer version'), bool('validate_only', 'Check only'), PROJECT],
    outputs: [o('published', 'boolean'), o('etag'), o('version', 'object'), o('parameters', 'object')],
  }),
  t({
    key: 'list_remote_config_versions', name: 'List Remote Config Versions', risk: 'read', method: 'GET', pathTemplate: op('rc_list_versions'),
    description: 'Published Remote Config versions, newest first: number, time, who published and how.',
    inputs: [num('page_size', 'Versions per page (max 300)'), s('page_token', 'nextPageToken from the previous page'), PROJECT],
    outputs: [o('versions', 'array'), o('rows', 'array'), o('nextPageToken')],
  }),
  t({
    key: 'rollback_remote_config', name: 'Rollback Remote Config', risk: 'write', method: 'POST', pathTemplate: op('rc_rollback'),
    description: 'Publish an earlier version again (as a new version).',
    inputs: [num('version_number', 'Version to roll back to', { required: true }), PROJECT],
    outputs: [o('rolled_back_to', 'number'), o('version', 'object'), o('etag'), o('parameters', 'object')],
  }),
]

// ─── Triggers ────────────────────────────────────────────────────────────

const triggers: ReferenceTemplate[] = [
  t({
    key: 'get_trigger_setup', name: 'Get Change Trigger Setup', risk: 'read', method: 'GET', pathTemplate: op('trigger_setup'),
    description: 'The webhook URL and a ready-to-deploy 2nd gen Cloud Function that posts Firestore (or Realtime Database) changes, signed with the connector\'s webhook secret, to a Webhook-triggered workflow.',
    inputs: [
      req('hook', 'The workflow\'s webhook slug (Webhook trigger)'), req('path', 'Document pattern, e.g. orders/{orderId} (Firestore) or /orders/{orderId} (Realtime Database)'),
      s('source', 'firestore or database', { defaultValue: 'firestore' }), s('events', 'Only these: created, updated, deleted (comma separated; empty = all)'),
      s('region', 'Function region (default: the connector\'s)'), s('function_name', 'Export name (default from the path, e.g. usertasksOrders)'), s('database', 'Named Firestore database or Realtime Database instance'),
    ],
    outputs: [o('webhook_url'), o('function_code'), o('secret_configured', 'boolean'), o('steps', 'array')],
  }),
]

export const FIREBASE_TEMPLATE_GROUPS: FirebaseTemplateGroup[] = [
  { id: 'firestore', title: 'Firestore (plain JSON)', apis: ['firestore.googleapis.com'], roles: 'roles/datastore.user (roles/datastore.viewer for reads)', templates: firestore },
  { id: 'firestore-rest', title: 'Firestore (typed REST)', apis: ['firestore.googleapis.com'], roles: 'roles/datastore.user (roles/datastore.viewer for reads)', templates: firestoreRest },
  { id: 'auth', title: 'Authentication', apis: ['identitytoolkit.googleapis.com'], roles: 'roles/firebaseauth.admin (roles/firebaseauth.viewer for reads)', templates: auth },
  { id: 'storage', title: 'Cloud Storage', apis: ['storage.googleapis.com'], roles: 'roles/storage.objectAdmin on the bucket (roles/storage.objectViewer for reads; roles/storage.admin for ACLs)', templates: storage },
  { id: 'rtdb', title: 'Realtime Database', apis: ['firebasedatabase.googleapis.com'], roles: 'roles/firebasedatabase.admin (roles/firebasedatabase.viewer for reads)', templates: rtdb },
  { id: 'messaging', title: 'Cloud Messaging', apis: ['fcm.googleapis.com'], roles: 'roles/firebasecloudmessaging.admin', templates: messaging },
  { id: 'functions', title: 'Cloud Functions', apis: [], roles: 'none for public or user-authenticated calls; roles/cloudfunctions.invoker or roles/run.invoker for service_account calls', templates: functions },
  { id: 'remote-config', title: 'Remote Config', apis: ['firebaseremoteconfig.googleapis.com'], roles: 'roles/firebaseremoteconfig.admin (…viewer for reads)', templates: remoteConfig },
  { id: 'triggers', title: 'Change triggers', apis: ['cloudfunctions.googleapis.com (in your project, to deploy the function)'], roles: 'none (setup only)', templates: triggers },
]

export const FIREBASE_REFERENCE_TEMPLATES: ReferenceTemplate[] = FIREBASE_TEMPLATE_GROUPS.flatMap((g) => g.templates)
