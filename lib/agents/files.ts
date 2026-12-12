/**
 * Files for a Run Agent step (server only): resolved file values (file
 * objects / lists) → the user-message parts for the model's API and the
 * files behind read_attached_file. Shared by the inline step and the queued
 * mode (the job stores the file values, not their bytes).
 */
import type { ExecuteAgentOptions } from '@/lib/agent-executor'
import { resolveAgentEndpoint } from './provider'
import type { LoadedAgent } from './prepare'

export interface RunAgentFiles {
  attachments: NonNullable<ExecuteAgentOptions['attachments']>
  summary: Array<{ name: string; size: number; mime_type: string; sent_as: string }>
}

export async function loadRunAgentFilesWithSummary(values: unknown[], tenantId: string, loaded: LoadedAgent): Promise<RunAgentFiles> {
  const { loadStepFiles } = await import('@/lib/workflow-files')
  const { buildAgentFileParts, AGENT_FILE_LIMITS } = await import('@/lib/agent-files')
  // Inline files (agent parameters' `{ name, mime_type, content_base64 }`, a sync run only): bytes already in hand.
  const { isInlineFile } = await import('./parameters')
  const { inlineStepFiles } = await import('./parameter-resolve')
  const inline = inlineStepFiles(values)
  const referenced = values.filter((v) => !isInlineFile(v))
  if (inline.length + referenced.length > AGENT_FILE_LIMITS.maxFiles) throw new Error(`Too many files (${inline.length + referenced.length}; at most ${AGENT_FILE_LIMITS.maxFiles})`)
  const loadedFiles = [
    ...(referenced.length ? await loadStepFiles(referenced, { tenantId, maxFiles: AGENT_FILE_LIMITS.maxFiles, maxTotalBytes: AGENT_FILE_LIMITS.maxTotalBytes }) : []),
    ...inline,
  ]
  if (loadedFiles.reduce((n, f) => n + f.size, 0) > AGENT_FILE_LIMITS.maxTotalBytes) throw new Error(`The files are larger than ${Math.round(AGENT_FILE_LIMITS.maxTotalBytes / 1024 / 1024)} MB together`)
  const endpoint = resolveAgentEndpoint(loaded.integration)
  const shaped = await buildAgentFileParts(loadedFiles, String(loaded.integration.config.base_url ?? ''), endpoint.kind)
  const ids = [...referenced, ...values.filter((v) => isInlineFile(v))].map((v: any) => (v && typeof v === 'object' && typeof v.id === 'string' ? v.id.toLowerCase() : undefined))
  return {
    attachments: { parts: shaped.parts, files: loadedFiles.map((f, i) => ({ id: ids[i], name: f.name, mime_type: f.mime_type, bytes: f.bytes })) },
    summary: shaped.summary,
  }
}

export async function loadRunAgentFiles(values: unknown, tenantId: string, loaded: LoadedAgent): Promise<RunAgentFiles['attachments']> {
  const list = Array.isArray(values) ? values : [values]
  return (await loadRunAgentFilesWithSummary(list, tenantId, loaded)).attachments
}
