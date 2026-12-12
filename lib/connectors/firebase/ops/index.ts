import { firebaseTriggerSnippet } from '../webhook'
import { AUTH_OPS } from './auth'
import { bad, required, txt, type Op } from './common'
import { FIRESTORE_OPS } from './firestore'
import { FUNCTION_OPS } from './functions'
import { MESSAGING_OPS } from './messaging'
import { REMOTE_CONFIG_OPS } from './remote-config'
import { RTDB_OPS } from './rtdb'
import { STORAGE_OPS } from './storage'

/** Trigger setup: the webhook URL for a workflow and the Cloud Function that posts changes to it. */
const triggerSetup: Op = async (ctx, values) => {
  const hook = required(values, 'hook')
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(hook)) bad('hook must be the workflow webhook slug (letters, digits, - and _).')
  const source = txt(values.source) === 'database' ? 'database' : 'firestore'
  const path = required(values, 'path')
  const events = txt(values.events).split(',').map((s) => s.trim()).filter((s) => ['created', 'updated', 'deleted'].includes(s))
  const appUrl = (ctx.appUrl ?? '').replace(/\/+$/, '') || 'https://<your UserTasks address>'
  const id = ctx.integrationId ?? '<integration id>'
  const webhookUrl = `${appUrl}/api/webhooks/firebase/${id}?hook=${encodeURIComponent(hook)}${events.length ? `&events=${events.join(',')}` : ''}`
  const code = firebaseTriggerSnippet({ webhookUrl, source, path, region: txt(values.region) || ctx.settings.functionsRegion, functionName: txt(values.function_name) || undefined, database: txt(values.database) || undefined })
  return {
    status: 200,
    data: {
      webhook_url: webhookUrl,
      function_code: code,
      secret_configured: Boolean(txt(ctx.authCfg.webhook_secret)),
      steps: [
        ctx.authCfg.webhook_secret ? 'The connector has a webhook secret.' : 'Set Webhook secret on the Firebase connector (any long random text) and save.',
        'In the Firebase project: firebase functions:secrets:set USERTASKS_WEBHOOK_SECRET and paste the same secret.',
        'Add function_code to your Cloud Functions source and deploy it (firebase deploy --only functions).',
        `Changes at ${path} now start the workflow whose webhook slug is ${hook}.`,
      ],
    },
  }
}

export const FIREBASE_OPS: Record<string, Op> = {
  ...FIRESTORE_OPS,
  ...AUTH_OPS,
  ...STORAGE_OPS,
  ...RTDB_OPS,
  ...MESSAGING_OPS,
  ...FUNCTION_OPS,
  ...REMOTE_CONFIG_OPS,
  trigger_setup: triggerSetup,
}
