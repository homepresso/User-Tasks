import type { DocPageDef } from '../types'
import { FIREBASE_RECOMMENDED_ROLES } from '@/lib/connectors/definitions/firebase'
import { FIREBASE_TEMPLATE_GROUPS } from '@/lib/connectors/firebase/templates'

/**
 * Docs page for the Firebase connector. The action tables are generated
 * from the connector's templates, so they never drift from what ships (a
 * contract test checks every action is listed).
 */

const RISK_LABEL = { read: 'Read', write: 'Change', destructive: '**Destructive**' } as const
const CONTROL = new Set(['page_size', 'page_token', 'all_pages', 'max_pages', 'max_documents', 'project_id', 'database_id'])
const cell = (text: string) => text.replace(/\|/g, '\\|').replace(/\n/g, ' ')

function actionTables(): string {
  return FIREBASE_TEMPLATE_GROUPS.map((group) => {
    const apis = group.apis.length ? `\n\nEnable: ${group.apis.map((a) => `\`${a}\``).join(', ')}. Role: ${group.roles}.` : `\n\nRole: ${group.roles}.`
    const rows = group.templates.map((t) => {
      const inputs = t.inputs.filter((i) => !CONTROL.has(i.name)).map((i) => `\`${i.name}\`${i.required ? '*' : ''}`)
      if (t.inputs.some((i) => i.name === 'all_pages')) inputs.push('paging')
      const outputs = t.outputs.filter((o) => !['pages', 'truncated'].includes(o.name)).map((o) => `\`${o.name}\``)
      return `| ${cell(t.name)} | ${RISK_LABEL[t.risk ?? 'write']} | ${cell(t.description)} | ${inputs.join(', ') || '—'} | ${outputs.join(', ') || '—'} |`
    })
    return `### ${group.title}${apis}\n\n| Action | Risk | What it does | Inputs (* required) | Outputs |\n|---|---|---|---|---|\n${rows.join('\n')}`
  }).join('\n\n')
}

const count = FIREBASE_TEMPLATE_GROUPS.reduce((n, g) => n + g.templates.length, 0)

export const FIREBASE_CONNECTOR_PAGE: DocPageDef = {
  slug: 'integrations/firebase',
  title: 'Firebase connector',
  description: 'Run a Firebase app from UserTasks: Firestore queries, batches and counts in plain JSON, Authentication users, Storage files, Realtime Database, push notifications, callable functions as a Firebase user, Remote Config and change triggers.',
  tocDepth: 2,
  body: `
The **Firebase** connector (\`firebase\`) adds ${count} actions across Firestore, Authentication, Cloud Storage, Realtime Database, Cloud Messaging, Cloud Functions and Remote Config, with one service account. Every action becomes a reference: a workflow step, an app widget or lookup source, an agent tool, an API call (\`POST /api/v1/references/{id}/execute\`) and an MCP tool. It is built for running an existing Firebase app's back office in UserTasks: lists and dashboards over Firestore, ticket replies, user administration, file handling and the app's own callable functions.

The original Firestore actions (**List Documents**, **Get Document**, **Create Document**, **Update Document**, **Delete Document**, **Run Query**) keep their keys and requests, so existing references and workflows run unchanged.

## Set up

1. In the Firebase console open **Project settings → Service accounts** and generate a key, or better, create a dedicated service account in **IAM & Admin → Service accounts** with only the roles you need (see [Permissions](#permissions)).
2. In UserTasks go to **Integrations → Connectors → Databases** and choose **Firebase**. Paste the key file into **Service Account JSON**.
3. Set **Firebase project ID** (defaults to the key's project). Set **Storage bucket** if your bucket is \`<project>.appspot.com\` (projects created before October 2024) and **Realtime Database URL** if you use one.
4. To call callable functions as a Firebase user, set **Web API key** (Project settings → General) and **Act as uid** (for example your admin account's uid).
5. Choose **Access**: **Read only** for a first phase against production (see below), or **Read and write**.
6. Click **Test connection**. It checks each service in turn and stops at the first failure, naming the step and the role to grant: \`Step 3 (Authentication) failed: The service account is missing roles/firebaseauth.admin …\`.

\`\`\`yaml
connector_key: firebase
name: Firebase (production, read only)
config:
  project_id: my-app-123
  storage_bucket: my-app-123.firebasestorage.app
  functions_region: us-central1
  access_mode: read_only
  services: firestore, auth, storage
credentials:
  service_account_json: "\${FIREBASE_SA_KEY_JSON}"
\`\`\`

The key is stored encrypted and never shown again. Tokens last one hour and are cached per workspace.

### Read-only first phase

Set **Access** to **Read only** and grant the service account only viewer roles: \`roles/datastore.viewer\`, plus \`roles/firebaseauth.viewer\`, \`roles/storage.objectViewer\` and \`roles/firebasedatabase.viewer\` for the services you read. The connector then refuses every **Change** and **Destructive** action, whatever its references say, and the original REST actions may only GET or run queries. Cloud Functions calls (including **Call Callable Function (Read)**) are refused too, unless the function's name is listed in **Functions allowed in read-only mode** (empty by default): list only functions that do not change data. Test connection names the viewer roles and skips the Cloud Messaging dry run (sending needs an admin role). Switch Access to **Read and write**, and add the write roles, when you are ready.

## Permissions

Grant the smallest set of roles. Pick the rows you need:

${FIREBASE_RECOMMENDED_ROLES.map((r) => `- ${r}`).join('\n')}

Enable each API you use (**APIs & Services → Library**); a call to a disabled API fails with \`SERVICE_DISABLED\` and names the API.

## Plain JSON

The plain-JSON actions read and write ordinary JSON. You never write Firestore's typed values (\`{"stringValue": …}\`).

- **Documents out.** \`{ id, path, data, createTime, updateTime }\`, and \`rows\`, one flat row per document: \`{ _id, _path, ...fields, _createTime, _updateTime }\`. Timestamps are ISO text and references are document names.
- **Mapping outputs in a workflow.** Each output of an action is the field of that name in its result. In a **Call API / Reference** step on **Read Document**, the output \`data\` is the document's fields (\`{{ticket.subject}}\` when mapped to \`ticket\`), \`row\` its flat row and \`exists\` true or false; the whole result is \`{{<step>_response}}\`.
- **Values in.** Plain JSON. Use \`{"$timestamp": "2026-12-01T10:00:00Z"}\`, \`{"$reference": "users/alice"}\`, \`{"$geopoint": {"latitude": 40.7, "longitude": -74}}\` or \`{"$bytes": "<base64>"}\` for typed values, or set \`iso_strings_as_timestamps\`.
- **Field transforms** in **Set Document**, **Update Document Fields** and **Batch Write**: \`{"$serverTimestamp": true}\`, \`{"$increment": 1}\`, \`{"$maximum": n}\`, \`{"$minimum": n}\`, \`{"$arrayUnion": [...]}\`, \`{"$arrayRemove": [...]}\` and \`{"$delete": true}\` (removes the field). For example, a support ticket reply:

\`\`\`json
{
  "document_path": "support_tickets/T123",
  "data": {
    "messages": { "$arrayUnion": [{ "senderType": "support", "message": "Thanks, refunded.", "timestamp": { "$timestamp": "2026-12-02T09:30:00Z" } }] },
    "status": "in_progress",
    "lastReplyAt": { "$serverTimestamp": true },
    "updatedAt": { "$serverTimestamp": true }
  }
}
\`\`\`

## Queries

**Query Collection** takes \`collection\` and plain \`where\`, \`order_by\` and \`limit\`:

\`\`\`json
{
  "collection": "bookings",
  "where": [{ "field": "status", "op": "in", "value": ["confirmed", "paid"] }, { "field": "classDate", "op": ">=", "value": { "$timestamp": "2026-12-01T00:00:00Z" } }],
  "order_by": "classDate desc",
  "limit": 50
}
\`\`\`

- Operators: \`==\`, \`!=\`, \`<\`, \`<=\`, \`>\`, \`>=\`, \`array-contains\`, \`array-contains-any\`, \`in\` and \`not-in\` (up to 30 values). \`== null\` becomes an is-null filter. Wrap clauses in \`{"or": [...]}\` to OR them, and use \`{"status": "open"}\` as shorthand for equality.
- \`collection_group: true\` queries every collection with that id at any depth. \`parent_path\` queries below one document.
- **Prefix search**: \`prefix_field\` plus \`prefix\` finds documents whose field starts with the text. It is case-sensitive, and an index on that field is needed.
- **Paging.** \`all_pages\` follows query cursors (\`page_size\`, default 300) up to \`max_pages\` (default 10, max 50) and 5,000 documents. Without it you get one page. In both cases \`next_cursor\` (with \`truncated: true\`) continues where the result stopped: pass it back as \`start_after\`.
- Firestore asks for a composite index for some filter and sort combinations. The error then says so, and Google's message contains the link that creates the index.
- **Count / Sum / Average Documents** runs \`count\`, \`sum(field)\` and \`avg(field)\` on the server (up to 5 aggregations per call) for dashboard numbers, without reading the documents.
- **Read Many Documents** reads up to 300 documents by path, or by \`document_ids\` in one collection. Use it for joins, such as the hosts of a page of classes.

## Firestore as a data source

Use the plain-JSON actions in the **New reference** wizard (Integrations → the Firebase connector → New reference). Pick **Query Collection** or **List Collection Documents**, enter a collection, test, choose the \`rows\` level and pick the fields. The saved reference returns plain rows (no typed values) that app widgets, tables, lookups and objects can use, and it pages on the server. **List Collections** lists the collection ids to choose from.

## Batches and transactions

- **Batch Write** applies up to 500 writes atomically: all of them or none. Each write is \`{"op": "set" | "update" | "create" | "delete", "path": "…", "data": {…}, "merge": true, "precondition": {"exists": true} | {"update_time": "…"}}\`. Split larger jobs into batches of 500 (a workflow loop).
- **Transactions.** **Begin Transaction** returns an id. Pass it as \`transaction\` to **Read Document**, **Read Many Documents** or **Query Collection** (those reads lock what they read), then to **Commit Transaction** with the writes. If anything you read has changed since, the commit fails with \`ABORTED\`; start again. **Rollback Transaction** abandons it. A transaction left idle for 270 seconds expires.
- **Optimistic concurrency without a transaction.** Read the document, then write with \`current_update_time\` set to its \`updateTime\`. The write fails if someone changed the document in between.

## Cloud Functions

**Call Callable Function** speaks the onCall protocol: it POSTs \`{"data": …}\` to \`https://<region>-<project>.cloudfunctions.net/<function_name>\` (or \`url\`) and returns \`result\`.

- **As a Firebase user** (\`auth: user\`, the default once **Act as** names a user): UserTasks signs a custom token for that uid with the service account key, exchanges it for an ID token with the Web API key, and sends that ID token. The function sees \`context.auth.uid\` and the user's claims, so admin callables that check an admin user work unchanged. The ID token is cached for its hour. Which uid is set by **Act as** (below).
- **As the service account** (\`auth: service_account\`): a Google-signed OIDC token for the function URL, for IAM-protected functions. Grant \`roles/cloudfunctions.invoker\` or \`roles/run.invoker\`.
- **Errors.** A function's \`HttpsError\` keeps its status, message and details: \`error_status\` (\`FAILED_PRECONDITION\`), \`error_code\` (\`details.code\`, for example \`over_capacity\`), \`error_text\` and \`error_details\`. By default the step fails with \`FAILED_PRECONDITION (HTTP 400): …\`. Set \`errors_as_result: true\` to get \`ok: false\` and those fields as the result instead, so an app rule or workflow can branch on them.
- Make one reference per function. Create it from **Call Callable Function** and set \`function_name\` as the reference's default, for example **adminListPromoCodes**.
- **Call Callable Function** and **Call HTTP Function** are treated as **Destructive**, because a function can do anything. Use **Call Callable Function (Read)** only for functions that only read; reports, tables and lookups may run those.
- Tokens are only sent to \`*.cloudfunctions.net\`, \`*.run.app\`, \`*.web.app\`, \`*.firebaseapp.com\` and the hosts listed in **Function hosts**.

### Act as: a fixed uid or the signed-in person

The connector's **Act as (callable functions)** setting picks the Firebase user a call acts as:

| Act as | Calls as | No signed-in person (webhooks, schedules, triggers) |
|---|---|---|
| **A fixed uid** (default) | the connector's **Act as uid** | the fixed uid |
| **The signed-in person** | the person, matched by email | fails with \`NO_SIGNED_IN_USER\` |
| **The signed-in person, else the fixed uid** | the person; the fixed uid when they have no Firebase user | the fixed uid |

Connectors saved before this setting keep calling as the fixed uid.

**Who is the signed-in person?**

- In an app (widgets, row actions, buttons that call a reference): the person viewing the app.
- In a workflow: the person who completed the task that resumed the run, else the person who started it (the same person a Run Agent step acts for). Runs started by a webhook, a schedule, a trigger or a public form have nobody, so **The signed-in person** fails there.
- Running the reference yourself (Test, the API, MCP): you.
- Form lookups, data table fields and reports are shared and cached, so they pass nobody (use the fixed uid there).

UserTasks decides the person on the server. It never comes from a request, an input or a variable.

**How the match works.** UserTasks looks the person's email up in Firebase Authentication with the service account (\`accounts:lookup\`; grant \`roles/firebaseauth.viewer\`). Emails are compared case-insensitively after trimming. The match is used only if all of these hold, and otherwise the call fails with the code shown:

- The person's UserTasks email is verified (\`USERTASKS_EMAIL_UNVERIFIED\`).
- Exactly one Firebase user has that address (none: \`FIREBASE_USER_NOT_FOUND\`; several: \`FIREBASE_USER_AMBIGUOUS\`).
- That Firebase user is not disabled (\`FIREBASE_USER_DISABLED\`), and its \`emailVerified\` is true (\`FIREBASE_EMAIL_UNVERIFIED\`).

Only "no Firebase user" falls back to the fixed uid, and only with **The signed-in person, else the fixed uid**. An unverified, disabled or ambiguous match always fails. Matches are cached for 5 minutes and misses for 1 minute.

**Per reference.** \`as_user: "signed_in"\` or \`"fixed"\` overrides the connector's setting for one reference. \`as_uid\` names a uid outright and wins over both. Only people who can edit the reference or the connector can set \`as_uid\` or \`as_user: "fixed"\`. Values that come from an app viewer, a form, an agent or a report never choose the identity: a call where they try is refused (\`AS_UID_NOT_ALLOWED\`, \`AS_USER_NOT_ALLOWED\`). Use a fixed value in the reference instead. The result's \`as_uid\` is the uid used, and \`as_user\` (\`signed_in\` or \`fixed\`) says which identity it was. The call log records the UserTasks person and the Firebase uid under \`_acting\`. Tokens are never logged.

**Test connection.** With a signed-in mode, the test also reports whether you (the person running it) match a Firebase user. A failed match is reported without failing the test.

## Change triggers

To start a workflow when a Firestore document (or Realtime Database path) changes:

1. Create a workflow with a **Webhook** trigger and note its webhook slug.
2. Set **Webhook secret** on the connector (**Integrations → Connectors → Firebase**, under credentials; it shows **Not set** until you do): any long random text. The other credentials stay as they are.
3. Run **Get Change Trigger Setup** with \`hook\` (the slug) and \`path\` (for example \`bookings/{bookingId}\`). It returns the webhook URL and the code of a 2nd gen Cloud Function.
4. In your Firebase project, run \`firebase functions:secrets:set USERTASKS_WEBHOOK_SECRET\` with the same secret. Add the function to your functions source and deploy it.

The function posts every change to \`/api/webhooks/firebase/<integration id>?hook=<slug>\`, signed with \`X-UserTasks-Signature: sha256=<HMAC-SHA256 of "<timestamp>.<body>">\` and \`X-UserTasks-Timestamp\`. UserTasks refuses unsigned deliveries and timestamps more than 5 minutes off, and starts the workflow only once per event id (the function retries on errors). Add \`&events=created,updated\` to the URL to ignore deletes. The workflow gets these variables:

- \`firebase_event\`: \`created\`, \`updated\` or \`deleted\`
- \`firebase_path\`, \`firebase_document_id\` and \`firebase_collection\`
- \`before\` and \`after\` (plain JSON), and \`data\` (\`after\`, or \`before\` for a delete; for another backend's envelope such as \`{ id, type, createdAt, data }\`, its own \`data\`)
- \`changed_fields\` and \`params\`
- the webhook's payload mappings

**Other signed webhooks.** Set **Webhook signature format** to *HMAC-SHA256 of the body* and **Webhook signature header** to the backend's header (for example \`X-Acme-Signature\`). The same endpoint then accepts that backend's \`sha256=<hex>\` signed events. They have no timestamp, so the event id (or a hash of the body) stops repeats.

**Without deploying a function.** Schedule a workflow (every 5 minutes, say) that runs **Documents Changed Since** on a field your app sets on every write, such as \`updatedAt\`. Use \`lookback_minutes\` a little longer than the schedule, or keep \`next_since\` (in a data table) and pass it back as \`since\`. Firestore cannot filter on a document's own update time, so the field is needed.

## Safety

- **Risk levels.** Every action is marked **Read**, **Change** or **Destructive**. Destructive covers deletes, access changes (disable / enable users, custom claims, revoking sessions, public files), credentials and links that grant access (custom tokens, sign-in and reset links, signed URLs, download URLs), whole-template Remote Config publishes, and function calls. Agents always ask a person before a destructive call, and MCP clients must pass \`confirm: true\`. **Access: Read only** turns off everything that is not Read.
- **Credentials in results.** Email action links, custom tokens and signed URLs are masked in the integration call log. The value is still in the step's output for the next step to use.
- **Dry runs.** \`dry_run\` on push sends and \`validate_only\` on Remote Config check without delivering or publishing.
- **Limits.** Batches take at most 500 writes, uploads and downloads at most 50 MB, and push to many devices at most 500 tokens per call.

## Errors

Failures keep Google's status and body. \`error_message\` starts with the code, for example \`PERMISSION_DENIED (HTTP 403): …\`, followed by what to do: the role to grant, the API to enable, the index to create, the bucket to set. A 401 is retried once with a fresh token, and a 429 after \`Retry-After\`.

## Actions

${actionTables()}
`,
}
