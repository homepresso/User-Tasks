import type { ConnectorDefinition } from '../registry'
import { FIREBASE_REFERENCE_TEMPLATES } from '../firebase/templates'

/**
 * Firebase: Firestore, Authentication, Cloud Storage, Realtime Database,
 * Cloud Messaging, Cloud Functions (callable / HTTP, also as a Firebase
 * user), Remote Config and change triggers, with one service account.
 * Runtime: lib/connectors/firebase (executor 'firebase' in
 * lib/reference-executor, on the gcp connector's token and HTTP code).
 * The original Firestore REST actions keep their keys and requests.
 */

export const FIREBASE_SCOPE_LEGACY = 'https://www.googleapis.com/auth/datastore'

function serviceAccountProjectId(json: unknown): string {
  if (typeof json !== 'string' || !json.trim()) return ''
  try {
    const parsed = JSON.parse(json)
    return typeof parsed?.project_id === 'string' ? parsed.project_id : ''
  } catch {
    return ''
  }
}

/** Firestore REST root for a project + database (both are single path segments). */
export function firestoreBaseUrl(projectId: string, databaseId: string): string {
  return `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/databases/${encodeURIComponent(databaseId || '(default)')}/documents`
}

export const FIREBASE_RECOMMENDED_ROLES = [
  'Read-only first phase (Access: Read only): roles/datastore.viewer, plus roles/firebaseauth.viewer, roles/storage.objectViewer and roles/firebasedatabase.viewer only for the services you read; no messaging, write or admin roles (Test connection then skips the Cloud Messaging dry run)',
  'Firestore: roles/datastore.user (Cloud Datastore User); roles/datastore.viewer for read-only',
  'Authentication: roles/firebaseauth.admin (Firebase Authentication Admin); roles/firebaseauth.viewer for read-only',
  'Cloud Storage: roles/storage.objectAdmin on the bucket; roles/storage.objectViewer for read-only (Make File Public needs roles/storage.admin)',
  'Realtime Database: roles/firebasedatabase.admin; roles/firebasedatabase.viewer for read-only',
  'Cloud Messaging: roles/firebasecloudmessaging.admin (Firebase Cloud Messaging API Admin)',
  'Remote Config: roles/firebaseremoteconfig.admin; roles/firebaseremoteconfig.viewer for read-only',
  'Cloud Functions as the service account (IAM-protected functions): roles/cloudfunctions.invoker (1st gen) or roles/run.invoker (2nd gen). Calling as a Firebase user needs no role, only the Web API key; Act as "the signed-in person" also needs roles/firebaseauth.viewer to find the person by email',
  'Or, for a trusted admin connector: roles/firebase.admin (Firebase Admin) covers all of the above',
]

const text = (v: unknown) => String(v ?? '').trim()

export const firebaseConnector: ConnectorDefinition = {
  key: 'firebase',
  name: 'Firebase',
  description: 'Firebase with a Google service account: Firestore (plain-JSON queries, batches, transactions, counts), Authentication users, Cloud Storage files, Realtime Database, Cloud Messaging push, Cloud Functions (also as a Firebase user), Remote Config and change triggers',
  category: 'database',
  icon: 'Flame',
  color: '#FFCA28',
  docsUrl: 'https://firebase.google.com/docs/reference/rest',
  recommendedPermissions: {
    title: 'Recommended IAM roles (least privilege: pick the rows for the services you use)',
    items: FIREBASE_RECOMMENDED_ROLES,
    note: 'Grant roles to the service account on the project (IAM & Admin → IAM). Every action is labelled Read, Change or Destructive; agents ask a person before a Destructive one. For a read-only phase set Access to Read only and grant only viewer roles. Test connection checks each service and names the missing role.',
  },
  fields: [
    {
      key: 'access_mode',
      label: 'Access',
      type: 'select',
      defaultValue: 'read_write',
      options: [
        { value: 'read_write', label: 'Read and write (every action, by its risk level)' },
        { value: 'read_only', label: 'Read only (only Read actions run; for a first phase against production)' },
      ],
      helpText: 'Read only refuses every Change and Destructive action on this connector, whatever its references say. Pair it with viewer roles on the service account (see Recommended IAM roles).',
    },
    {
      key: 'read_only_functions',
      label: 'Functions allowed in read-only mode',
      type: 'textarea',
      placeholder: 'adminListPromoCodes\nadminListGiftCards',
      visibleWhen: { field: 'access_mode', equals: 'read_only' },
      helpText: 'With Access set to Read only, Cloud Functions calls (callable, read variant and HTTP) are refused unless the function name is listed here, one per line or comma separated. List only functions that do not change data. Empty = no function calls.',
    },
    {
      key: 'project_id',
      label: 'Firebase project ID',
      type: 'text',
      placeholder: 'my-firebase-project',
      helpText: 'Firebase console → Project settings → Project ID (not the App ID). Defaults to the service account\'s project_id.',
    },
    {
      key: 'database_id',
      label: 'Firestore database ID',
      type: 'text',
      placeholder: '(default)',
      required: true,
      defaultValue: '(default)',
      helpText: 'Use (default) unless you created a named Firestore database.',
    },
    {
      key: 'storage_bucket',
      label: 'Storage bucket',
      type: 'text',
      placeholder: 'my-firebase-project.firebasestorage.app',
      helpText: 'Firebase console → Storage (gs://…). Default: <project>.firebasestorage.app; projects created before October 2024 use <project>.appspot.com.',
    },
    {
      key: 'database_url',
      label: 'Realtime Database URL',
      type: 'text',
      placeholder: 'https://my-firebase-project-default-rtdb.firebaseio.com',
      helpText: 'Only if you use the Realtime Database (Firebase console → Realtime Database). Default: https://<project>-default-rtdb.firebaseio.com.',
    },
    {
      key: 'functions_region',
      label: 'Cloud Functions region',
      type: 'text',
      placeholder: 'us-central1',
      defaultValue: 'us-central1',
      helpText: 'Region of your callable / HTTP functions (actions can override it).',
    },
    {
      key: 'web_api_key',
      label: 'Web API key',
      type: 'text',
      placeholder: 'AIza…',
      helpText: 'For calling functions as a Firebase user (Project settings → General → Web API key). Not a secret in Firebase, but it is stored with the connector.',
    },
    {
      key: 'function_act_as',
      label: 'Act as (callable functions)',
      type: 'select',
      defaultValue: 'fixed',
      options: [
        { value: 'fixed', label: 'A fixed uid (the Act as uid below)' },
        { value: 'email_match', label: 'The signed-in person (matched by email)' },
        { value: 'email_match_or_fixed', label: 'The signed-in person, else the fixed uid' },
      ],
      helpText: 'Which Firebase Auth user calls functions as. "The signed-in person" is the app viewer, or the person who started the workflow run (or completed the task that resumed it), found in Firebase Authentication by email: both their UserTasks address and the Firebase user\'s address must be verified, the Firebase user must not be disabled, and exactly one user may match, else the call fails. Webhook, schedule and trigger runs have no signed-in person: they fail (NO_SIGNED_IN_USER) unless the fallback to the fixed uid is chosen. Finding users by email needs roles/firebaseauth.viewer. Needs the Web API key.',
    },
    {
      key: 'default_function_uid',
      label: 'Act as uid (callable functions)',
      type: 'text',
      placeholder: 'k3Jf…',
      visibleWhen: { field: 'function_act_as', notEquals: 'email_match' },
      helpText: 'The Firebase Auth uid this connector acts as when calling callable functions (e.g. the admin account admin callables check), and the fallback of "The signed-in person, else the fixed uid". Needs the Web API key.',
    },
    {
      key: 'function_hosts',
      label: 'Function hosts',
      type: 'text',
      placeholder: 'api.example.com',
      helpText: 'Optional: extra hosts (comma separated) that may receive tokens when calling functions by URL. *.cloudfunctions.net, *.run.app, *.web.app and *.firebaseapp.com are always allowed.',
    },
    {
      key: 'services',
      label: 'Services to test',
      type: 'text',
      placeholder: 'firestore, auth, storage, rtdb, fcm',
      helpText: 'Which services Test connection checks (empty = all). Leave out the ones this project does not use.',
    },
    {
      key: 'webhook_signature_header',
      label: 'Webhook signature header',
      type: 'text',
      placeholder: 'X-UserTasks-Signature',
      helpText: 'Change trigger: the header carrying the signature. Keep the default for the generated Cloud Function; set e.g. X-Acme-Signature for another backend\'s signed webhooks.',
    },
    {
      key: 'webhook_signature_mode',
      label: 'Webhook signature format',
      type: 'select',
      defaultValue: 'timestamp',
      options: [
        { value: 'timestamp', label: 'HMAC-SHA256 of "<timestamp>.<body>" (generated function; replay-protected)' },
        { value: 'body', label: 'HMAC-SHA256 of the body (sha256=<hex>; other backends)' },
      ],
      helpText: 'How change-trigger deliveries are signed with the webhook secret.',
    },
  ],
  credentialFields: [
    {
      key: 'service_account_json',
      label: 'Service Account JSON',
      type: 'textarea',
      required: true,
      validation: { type: 'json_object' },
      placeholder: '{\n  "type": "service_account",\n  "project_id": "...",\n  "client_email": "...",\n  "private_key": "..."\n}',
      helpText: 'Firebase console → Project settings → Service accounts → Generate new private key (or a dedicated account from IAM with only the roles you need). Stored encrypted.',
      exampleText: '{"type":"service_account","project_id":"my-project","client_email":"firebase-bot@my-project.iam.gserviceaccount.com"}',
    },
    {
      key: 'webhook_secret',
      label: 'Webhook secret (optional)',
      type: 'password',
      helpText: 'For change triggers: any long random text. Put the same value in the Cloud Function\'s USERTASKS_WEBHOOK_SECRET; deliveries without a valid signature are refused.',
    },
  ],
  webhook: {
    path: '/api/webhooks/firebase/{integration_id}?hook=<workflow webhook slug>',
    secretField: 'webhook_secret',
    note: 'For Webhook-triggered workflows on Firestore / Realtime Database changes: the generated Cloud Function posts here (add &events=created,updated,deleted to filter), signed with the same Webhook secret in its USERTASKS_WEBHOOK_SECRET.',
    docsPath: '/docs/integrations/firebase',
  },
  referenceTemplates: FIREBASE_REFERENCE_TEMPLATES,
  /**
   * Stored configs from older versions: /v1/apps/ base URLs (Aug–Oct 2026
   * rename) are repaired, and integrations made before the firebase executor
   * (generic google_service_account, datastore scope) move to it with the
   * project and database read from their base URL. Idempotent.
   */
  upgradeIntegrationConfig: (stored) => {
    let out = stored
    const base = out?.base_url
    if (typeof base === 'string' && base.startsWith('https://firestore.googleapis.com/v1/apps/')) {
      out = { ...out, base_url: base.replace('https://firestore.googleapis.com/v1/apps/', 'https://firestore.googleapis.com/v1/projects/') }
    }
    const auth = out?.auth_config
    if (auth && auth._executor === 'google_service_account') {
      const m = /\/v1\/projects\/([^/]+)\/databases\/([^/]+)\/documents/.exec(String(out.base_url ?? ''))
      const { scopes: _scopes, impersonate_email: _subject, ...rest } = auth
      out = {
        ...out,
        auth_config: {
          ...rest,
          _executor: 'firebase',
          project_id: m ? decodeURIComponent(m[1]) : serviceAccountProjectId(auth.service_account_json),
          database_id: m ? decodeURIComponent(m[2]) : '(default)',
        },
      }
    }
    return out
  },
  buildIntegrationConfig: (config, credentials) => {
    // Older rows stored the project as app_id.
    const projectId = text(config.project_id || config.app_id || serviceAccountProjectId(credentials.service_account_json))
    const databaseId = text(config.database_id) || '(default)'
    return {
      base_url: firestoreBaseUrl(projectId, databaseId),
      auth_type: 'bearer',
      auth_config: {
        _executor: 'firebase',
        access_mode: text(config.access_mode) === 'read_only' ? 'read_only' : 'read_write',
        read_only_functions: text(config.read_only_functions),
        service_account_json: credentials.service_account_json,
        project_id: projectId,
        database_id: databaseId,
        storage_bucket: text(config.storage_bucket),
        database_url: text(config.database_url),
        functions_region: text(config.functions_region) || 'us-central1',
        web_api_key: text(config.web_api_key),
        function_act_as: ['email_match', 'email_match_or_fixed'].includes(text(config.function_act_as)) ? text(config.function_act_as) : 'fixed',
        default_function_uid: text(config.default_function_uid),
        function_hosts: text(config.function_hosts),
        services: text(config.services),
        webhook_signature_header: text(config.webhook_signature_header),
        webhook_signature_mode: text(config.webhook_signature_mode) || 'timestamp',
        ...(credentials.webhook_secret ? { webhook_secret: credentials.webhook_secret } : {}),
      },
    }
  },
}
