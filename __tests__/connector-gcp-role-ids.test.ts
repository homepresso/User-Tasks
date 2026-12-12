import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

/**
 * Every Google Cloud IAM role id that the Firebase and Google Cloud
 * connectors print (recommended roles, Test connection hints, 403 errors)
 * must be a real predefined role — admins paste these straight into
 * `gcloud projects add-iam-policy-binding`. Checked against the Google
 * predefined-roles reference. Add a role here only after confirming it there.
 */
const KNOWN_GOOGLE_ROLES = new Set([
  'roles/billing.viewer', 'roles/browser', 'roles/viewer',
  'roles/cloudfunctions.developer', 'roles/cloudfunctions.invoker', 'roles/cloudsql.editor',
  'roles/compute.instanceAdmin.v1', 'roles/compute.securityAdmin', 'roles/compute.storageAdmin',
  'roles/container.clusterAdmin',
  'roles/datastore.user', 'roles/datastore.viewer',
  'roles/firebase.admin', 'roles/firebaseauth.admin', 'roles/firebaseauth.viewer',
  'roles/firebasecloudmessaging.admin',
  'roles/firebasedatabase.admin', 'roles/firebasedatabase.viewer',
  'roles/firebaseremoteconfig.admin', 'roles/firebaseremoteconfig.viewer',
  'roles/iam.roleAdmin', 'roles/iam.serviceAccountAdmin', 'roles/iam.serviceAccountKeyAdmin',
  'roles/iam.serviceAccountTokenCreator', 'roles/iam.serviceAccountUser',
  'roles/logging.viewer', 'roles/monitoring.viewer', 'roles/pubsub.editor',
  'roles/resourcemanager.projectIamAdmin', 'roles/run.developer', 'roles/run.invoker',
  'roles/secretmanager.admin', 'roles/secretmanager.secretAccessor', 'roles/secretmanager.secretVersionAdder',
  'roles/serviceusage.serviceUsageAdmin',
  'roles/storage.admin', 'roles/storage.objectAdmin', 'roles/storage.objectViewer',
])

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name)
    return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') ? [p] : []
  })
}

describe('Google Cloud role ids in connector text', () => {
  const sources = [...files('lib/connectors/firebase'), ...files('lib/connectors/gcp'), 'lib/connectors/definitions/firebase.ts', 'lib/connectors/definitions/gcp.ts']

  it('names only real predefined roles', () => {
    const unknown: string[] = []
    for (const file of sources) {
      // projects/<id>/roles/<custom> examples are custom roles, not predefined ones
      const text = readFileSync(file, 'utf8').replace(/(projects|organizations)\/[^/\s]+\/roles\/[\w.]+/g, '')
      for (const m of text.matchAll(/\broles\/[A-Za-z][\w.]*[\w]/g)) {
        if (!KNOWN_GOOGLE_ROLES.has(m[0])) unknown.push(`${file}: ${m[0]}`)
      }
    }
    expect(unknown).toEqual([])
  })

  it('uses the Firebase Cloud Messaging API Admin role id', () => {
    const all = sources.map((f) => readFileSync(f, 'utf8')).join('\n')
    expect(all).not.toMatch(/roles\/firebasemessaging\./)
    expect(all).toContain('roles/firebasecloudmessaging.admin')
  })
})
