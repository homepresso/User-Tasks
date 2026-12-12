'use server'

import { revalidatePath } from 'next/cache'
import { redirect } from 'next/navigation'
import type { ActionResult } from '@/lib/action-result'
import { runAction } from '@/lib/actions/run-action'
import { fromSession, requirePerm, ServiceError } from '@/lib/services/context'
import * as agents from '@/lib/services/agents'
import { findRecentDuplicate } from '@/lib/recent-duplicate'

/*
 * Agent designer actions — thin wrappers over lib/services/agents (field
 * allowlist, tenant validation of the provider / tools, versions, audit,
 * GitHub sync, queued deletes).
 */

export async function createAgent(data: { name: string; description?: string }) {
  const ctx = await fromSession()
  // A repeated submit (double click, retry) opens the agent this user just
  // created instead of adding a second one.
  const recent = ctx.actorId
    ? await findRecentDuplicate<{ id: string }>(ctx.supabase, 'agents', { tenant_id: ctx.tenantId, created_by: ctx.actorId, name: String(data.name ?? '').trim() })
    : null
  if (recent) redirect(`/agents/${recent.id}`)
  const agent = await agents.createAgent(ctx, { name: data.name, description: data.description || null })
  revalidatePath('/agents')
  redirect(`/agents/${agent.id}`)
}

export async function saveAgent(agentId: string, updates: Record<string, unknown>): Promise<ActionResult<{ version: number }>> {
  return runAction('saveAgent', 'Could not save the agent.', async () => {
    const agent = await agents.updateAgent(await fromSession(), agentId, updates as agents.AgentInput)
    revalidatePath('/agents')
    revalidatePath(`/agents/${agentId}`)
    return { version: Number(agent.version) || 1 }
  })
}

export async function deleteAgent(agentId: string) {
  await agents.deleteAgent(await fromSession(), agentId)
  revalidatePath('/agents')
}

/**
 * Delete several agents. Each is deleted on its own: one the caller may not
 * delete (an agent restricted by object grants they hold no Delete grant on,
 * or another refusal) is skipped and reported in `failed` — the rest are
 * still deleted. Agents not found (another workspace, or restricted from the
 * caller altogether) count as `missing`, like the list's bulk delete.
 */
export async function bulkDeleteAgents(agentIds: string[]): Promise<{ queued: number; missing: number; failed: Array<{ id: string; error: string }> }> {
  const ctx = await fromSession()
  // No permission at all is one refusal, not one per agent.
  requirePerm(ctx, 'agents.delete')
  const uniqueIds = Array.from(new Set(agentIds.map((id) => id.trim()).filter(Boolean)))
  const result = { queued: 0, missing: 0, failed: [] as Array<{ id: string; error: string }> }
  for (const id of uniqueIds) {
    try {
      await agents.deleteAgent(ctx, id)
      result.queued++
    } catch (error) {
      if (!(error instanceof ServiceError)) throw error
      if (error.code === 'not_found') result.missing++
      else result.failed.push({ id, error: error.message })
    }
  }
  revalidatePath('/agents')
  return result
}

export async function restoreAgentVersion(agentId: string, version: number): Promise<ActionResult<{ version: number }>> {
  return runAction('restoreAgentVersion', 'Could not restore that version.', async () => {
    const agent = await agents.restoreAgentVersion(await fromSession(), agentId, version)
    revalidatePath(`/agents/${agentId}`)
    return { version: Number(agent.version) || 1 }
  })
}

export async function saveAgentEvalCase(agentId: string, input: { id?: string | null; name: string; input_message: string; expected?: unknown; is_active?: boolean; parameters?: Record<string, unknown> | null }): Promise<ActionResult<{ case: any }>> {
  return runAction('saveAgentEvalCase', 'Could not save the test case.', async () => agents.saveEvalCase(await fromSession(), agentId, input))
}

export async function deleteAgentEvalCase(agentId: string, caseId: string): Promise<ActionResult<{ deleted: boolean }>> {
  return runAction('deleteAgentEvalCase', 'Could not delete the test case.', async () => agents.deleteEvalCase(await fromSession(), agentId, caseId))
}

export async function runAgentEvals(agentId: string, caseIds?: string[]): Promise<ActionResult<{ run: any }>> {
  return runAction('runAgentEvals', 'Could not start the evaluation.', async () => agents.startEvalRun(await fromSession(), agentId, { case_ids: caseIds }))
}

/** Upload a knowledge document (FormData `file`); returns the stored file object to add to output_config.knowledge.files. */
export async function uploadAgentKnowledgeFile(formData: FormData): Promise<ActionResult<{ name: string; url: string; path: string; ref?: string; size: number; mime_type: string }>> {
  return runAction('uploadAgentKnowledgeFile', 'Upload failed.', async () => {
    const file = formData.get('file')
    if (!file || typeof file === 'string') throw ServiceError.validation('No file was uploaded')
    const { uploadAgentKnowledgeFile: upload } = await import('@/lib/services/uploads')
    return upload(await fromSession(), { name: file.name, type: file.type, bytes: new Uint8Array(await file.arrayBuffer()) })
  })
}

/** Agents → Costs & budgets: the workspace's price overrides and budgets (settings.edit). */
export async function saveAgentCostSettings(input: { model_prices?: unknown; budgets?: unknown }) {
  return runAction('saveAgentCostSettings', 'Could not save the prices and budgets.', async () => {
    const result = await agents.saveAgentCostSettings(await fromSession(), input)
    revalidatePath('/agents/costs')
    return result
  })
}

/** Agents → Costs & budgets → Fetch latest pricing: the preview (settings.edit; nothing is saved). */
export async function fetchAgentPriceUpdates() {
  return runAction('fetchAgentPriceUpdates', 'Could not fetch the latest prices.', async () => agents.fetchPriceUpdates(await fromSession()))
}

/** Save the selected latest prices as this workspace's prices (settings.edit; hand-entered prices only when ticked). */
export async function applyAgentPriceUpdates(input: { keys: string[]; overwrite_manual?: string[] }) {
  return runAction('applyAgentPriceUpdates', 'Could not save the latest prices.', async () => {
    const result = await agents.applyPriceUpdates(await fromSession(), input)
    revalidatePath('/agents/costs')
    return result
  })
}
