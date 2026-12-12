import type { SupabaseClient } from '@supabase/supabase-js'
import { writeAudit } from '@/lib/audit-log'
import { createGitHubClient } from '@/lib/github-sync/client'
import { getGitHubSyncConnection } from '@/lib/github-sync/connection'
import { filesToManifest, manifestPath, type RepoFile, type SyncManifest } from '@/lib/github-sync/layout'
import { importTenantManifest } from '@/lib/portability/import'
import { createEmptyAssetIdMaps, type AssetIdMaps } from '@/lib/portability/id-maps'
import { CONFIG_SECTIONS, OCR_SECTION, TABLE_ROWS_SECTION, THEME_SECTION } from '@/lib/services/config'
import { hasPerm, ServiceError, type ServiceContext } from '@/lib/services/context'

/**
 * Deploy side of GitHub sync: reconstruct a tenant manifest from the repo at
 * a pinned commit and import it into THIS tenant. Repeated deploys are
 * idempotent — github_sync_asset_map records source→local ids so assets are
 * UPDATED rather than duplicated.
 */

async function loadAssetIdMapSeed(supabase: SupabaseClient, tenantId: string): Promise<AssetIdMaps> {
  const seed = createEmptyAssetIdMaps()
  const { data } = await (supabase as any)
    .from('github_sync_asset_map')
    .select('asset_type, source_id, local_id')
    .eq('tenant_id', tenantId)
    .limit(10000)
  for (const row of (data ?? []) as any[]) {
    const key = row.asset_type as keyof AssetIdMaps
    if (seed[key]) seed[key][String(row.source_id)] = String(row.local_id)
  }
  return seed
}

/** Fetch the repo state at a commit and rebuild the v3 manifest object. */
export async function fetchManifestFromRepo(params: {
  token: string
  owner: string
  repo: string
  commitSha: string
  pathPrefix: string
}): Promise<Record<string, any>> {
  const { token, owner, repo, commitSha, pathPrefix } = params
  const client = createGitHubClient(token)
  const commit = await client.getCommit(owner, repo, commitSha)
  const tree = await client.getTree(owner, repo, commit.treeSha)

  const manifestFile = manifestPath(pathPrefix)
  const manifestEntry = tree.find((entry) => entry.path === manifestFile)
  if (!manifestEntry) throw new Error(`No ${manifestFile} found at ${commitSha.slice(0, 8)} — run a push from the source workspace first`)

  const manifestText = await client.getBlobText(owner, repo, manifestEntry.sha)
  const syncManifest = JSON.parse(manifestText) as SyncManifest
  const blobShaByPath = new Map(tree.filter((e) => e.type === 'blob').map((e) => [e.path, e.sha]))

  // Only the indexed blobs are fetched; filesToManifest then rebuilds the
  // sections in index order (listed-but-missing files are skipped).
  const files: RepoFile[] = [{ path: manifestFile, content: manifestText }]
  for (const entry of syncManifest.index ?? []) {
    const blobSha = blobShaByPath.get(entry.file)
    if (!blobSha) continue // listed but missing — skip, preflight will surface counts
    files.push({ path: entry.file, content: await client.getBlobText(owner, repo, blobSha) })
  }
  return filesToManifest(files, pathPrefix, { indexOnly: true }).manifest
}

/**
 * The context a deployment imports with (pen test 2026-12-09 F-7: it used
 * to import with `permissions: null`, so anyone allowed to deploy could
 * write roles, MCP servers or log destinations): the deployer's LIVE
 * permissions in the workspace (membership required), capped by the
 * credential's permissions when an API key / token started it
 * (source.permission_ceiling). No deployer and no ceiling: refused.
 */
export async function deployerContext(supabase: SupabaseClient, deployment: Record<string, any>): Promise<ServiceContext> {
  const tenantId = String(deployment.tenant_id)
  const source = (deployment.source ?? {}) as Record<string, any>
  const ceiling = Array.isArray(source.permission_ceiling) ? new Set<string>(source.permission_ceiling.map(String)) : null
  let live: Set<string> | null = null
  if (deployment.created_by) {
    const { data, error } = await (supabase as any).rpc('user_jobs_actor', { p_user: deployment.created_by, p_tenant: tenantId })
    if (error) throw new Error(`Could not check the deployer's permissions: ${error.message}`)
    const actor = (data ?? {}) as { member?: boolean; permissions?: string[] }
    if (!actor.member) throw ServiceError.forbidden('Forbidden: the person who started this deployment is no longer a member of this workspace')
    live = new Set((actor.permissions ?? []).map(String))
  }
  const permissions = live && ceiling ? new Set([...ceiling].filter((p) => live!.has(p))) : live ?? ceiling
  if (!permissions) throw ServiceError.forbidden('Forbidden: this deployment has no person or credential to act as')
  return { db: supabase, supabase, tenantId, actorId: deployment.created_by ?? null, permissions, authKind: 'job', source: 'job' } as ServiceContext
}

/**
 * config_apply's per-section checks for a deployment (lib/services/config.ts
 * CONFIG_SECTIONS): view on every section the repo carries, create for new
 * assets and edit for ones already mapped to a local asset; settings.edit
 * for the theme / OCR singletons, data.manage_rows for table rows, and
 * sync.deploy itself. Unknown sections are refused.
 */
export function deployMissingPermissions(ctx: ServiceContext, manifest: Record<string, any>, idMapSeed: AssetIdMaps): Array<{ section: string; permission: string }> {
  const missing: Array<{ section: string; permission: string }> = []
  const need = (section: string, permission: string) => {
    if (!hasPerm(ctx, permission) && !missing.some((m) => m.section === section && m.permission === permission)) missing.push({ section, permission })
  }
  need('github_sync', 'sync.deploy')
  const known = new Set<string>(['format_version', THEME_SECTION, OCR_SECTION, TABLE_ROWS_SECTION])
  for (const def of CONFIG_SECTIONS) {
    known.add(def.section)
    const assets = Array.isArray(manifest[def.section]) ? manifest[def.section] : []
    if (!assets.length) continue
    need(def.section, def.view)
    const mapped = (idMapSeed as Record<string, Record<string, string>>)[def.type] ?? {}
    for (const asset of assets) {
      const sourceId = String((def.section === 'objects' ? asset?.generated_reference_id : asset?.id) ?? '')
      need(def.section, sourceId && mapped[sourceId] ? def.edit : def.create)
    }
  }
  if (manifest[THEME_SECTION] !== undefined) need(THEME_SECTION, 'settings.edit')
  if (manifest[OCR_SECTION] !== undefined) need(OCR_SECTION, 'settings.edit')
  if (Array.isArray(manifest[TABLE_ROWS_SECTION]) && manifest[TABLE_ROWS_SECTION].length) need(TABLE_ROWS_SECTION, 'data.manage_rows')
  for (const key of Object.keys(manifest)) if (!known.has(key)) missing.push({ section: key, permission: 'unknown section' })
  return missing
}

/** Process one claimed deployment row end to end. */
export async function runDeployment(supabase: SupabaseClient, deployment: Record<string, any>): Promise<void> {
  const tenantId = String(deployment.tenant_id)
  const source = (deployment.source ?? {}) as Record<string, any>

  try {
    const connection = await getGitHubSyncConnection(supabase, tenantId, { includeToken: true })
    if (!connection?.token) throw new Error('GitHub sync is not connected')

    const manifest = await fetchManifestFromRepo({
      token: connection.token,
      owner: String(source.owner ?? connection.owner),
      repo: String(source.repo ?? connection.repo),
      commitSha: String(source.commit_sha),
      pathPrefix: String(source.path_prefix ?? connection.pathPrefix),
    })

    const sectionCounts: Record<string, number> = {}
    for (const [section, assets] of Object.entries(manifest)) {
      if (Array.isArray(assets)) sectionCounts[section] = assets.length
    }

    if (deployment.dry_run) {
      await (supabase as any).from('github_deployments').update({
        status: 'completed',
        stats: { dry_run: true, sections: sectionCounts },
        completed_at: new Date().toISOString(),
      }).eq('id', deployment.id)
      await writeAudit({
        supabase, tenantId, actorId: deployment.created_by ?? null,
        objectType: 'github_sync', objectId: deployment.id,
        action: 'import',
        summary: `Dry-run deployment from ${source.owner}/${source.repo}@${String(source.commit_sha ?? '').slice(0, 8)} (no changes applied)`,
        metadata: { source, sections: sectionCounts, dry_run: true },
      })
      return
    }

    const idMapSeed = await loadAssetIdMapSeed(supabase, tenantId)
    // As the deployer, with config_apply's per-section checks (F-7).
    const ctx = await deployerContext(supabase, deployment)
    const missing = deployMissingPermissions(ctx, manifest, idMapSeed)
    if (missing.length) {
      const list = [...new Set(missing.map((m) => `${m.section}: ${m.permission}`))].join(', ')
      throw ServiceError.forbidden(`Forbidden: the deployment needs permissions the deployer doesn't have (${list})`)
    }
    const mappingsToRecord: Array<{ asset_type: string; source_id: string; local_id: string }> = []

    const result = await importTenantManifest({
      supabase,
      tenantId,
      actingUserId: deployment.created_by ?? undefined,
      serviceContext: ctx,
      manifest,
      mode: 'upsert',
      idMapSeed,
      onAssetWritten: (assetType: string, sourceId: string, localId: string) => {
        // onAssetWritten already reports the internal singular type
        // ('workflow', 'reference', …), which IS the AssetIdMaps key.
        mappingsToRecord.push({ asset_type: String(assetType), source_id: sourceId, local_id: localId })
      },
    } as any)

    if (mappingsToRecord.length > 0) {
      await (supabase as any).from('github_sync_asset_map').upsert(
        mappingsToRecord.map((m) => ({
          tenant_id: tenantId,
          ...m,
          source_repo: `${source.owner}/${source.repo}`,
          updated_at: new Date().toISOString(),
        })),
        { onConflict: 'tenant_id,asset_type,source_id' },
      )
    }

    await (supabase as any).from('github_deployments').update({
      status: 'completed',
      stats: {
        sections: sectionCounts,
        created: (result as any)?.counts ?? (result as any)?.created ?? null,
        updated: (result as any)?.updated ?? null,
        errors: (result as any)?.errors ?? [],
      },
      completed_at: new Date().toISOString(),
    }).eq('id', deployment.id)
    const totalAssets = Object.values(sectionCounts).reduce((sum, n) => sum + n, 0)
    await writeAudit({
      supabase, tenantId, actorId: deployment.created_by ?? null,
      objectType: 'github_sync', objectId: deployment.id,
      action: 'import',
      summary: `Deployed ${totalAssets} assets from ${source.owner}/${source.repo}@${String(source.commit_sha ?? '').slice(0, 8)}`,
      metadata: { source, sections: sectionCounts },
    })
  } catch (error: any) {
    await (supabase as any).from('github_deployments').update({
      status: 'failed',
      error: String(error?.message ?? error),
      completed_at: new Date().toISOString(),
    }).eq('id', deployment.id)
    await writeAudit({
      supabase, tenantId, actorId: deployment.created_by ?? null,
      objectType: 'github_sync', objectId: deployment.id,
      action: 'import',
      summary: `GitHub deployment failed: ${String(error?.message ?? error).slice(0, 200)}`,
      metadata: { source, failed: true },
    })
  }
}

/** Claim-and-run loop for the cron worker / kick endpoint. */
export async function processDeploymentQueue(supabase: SupabaseClient, workerId: string, maxJobs = 3): Promise<number> {
  let processed = 0
  for (let i = 0; i < maxJobs; i++) {
    const { data: claimed } = await (supabase as any).rpc('claim_next_github_deployment', { p_worker_id: workerId })
    const deployment = Array.isArray(claimed) ? claimed[0] : claimed
    if (!deployment) break
    await runDeployment(supabase, deployment)
    processed++
  }
  return processed
}
