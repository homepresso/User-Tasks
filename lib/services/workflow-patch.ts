/**
 * Layout and partial edits of a workflow draft — small calls for workflows
 * of any size (POST /api/v1/workflows/{id}/layout and /patch, MCP
 * workflows_layout / workflows_patch, the in-app Agent).
 *
 * Both read the draft, apply the change in memory (lib/workflow-patch) and
 * save it through updateWorkflow — the same permission (workflows.edit or an
 * Edit grant), credential scope, graph validation, object-binding check,
 * audit, sync capture and draft semantics as PATCH /workflows/{id} — guarded
 * on the draft's updated_at, so a save made in between is never overwritten
 * (409, nothing saved). Results are compact summaries, never the definition.
 */

import { ServiceError, type ServiceContext } from './context'
import { loadWorkflowDraft, readabilityOf, updateWorkflow } from './workflows'
import { applyWorkflowLayout, applyWorkflowPatch, WorkflowPatchError, type WorkflowLayoutInput, type WorkflowPatchOp, type WorkflowSwimlane } from '@/lib/workflow-patch'
import { validateWorkflow } from '@/lib/workflow-validation'
import { assessWorkflowLayout, autoLayoutWorkflow } from '@/lib/workflow-readability'
import type { WorkflowNode } from '@/lib/workflow-schema'

type Expected = { expected_updated_at?: string | null }

function assertFresh(draft: { updated_at: string | null }, expected: string | null | undefined) {
  if (expected && draft.updated_at && draft.updated_at !== expected) {
    throw new ServiceError('conflict', 'The workflow draft was changed since you read it. Read it again and retry.', { status: 409, details: { updated_at: draft.updated_at } })
  }
}

function asValidation<T>(fn: () => T): T {
  try {
    return fn()
  } catch (error) {
    if (error instanceof WorkflowPatchError) throw ServiceError.validation(error.message)
    throw error
  }
}

const lanesOf = (raw: unknown): WorkflowSwimlane[] => (Array.isArray(raw) ? raw.filter((l) => l && typeof l === 'object' && typeof (l as WorkflowSwimlane).id === 'string') as WorkflowSwimlane[] : [])

/**
 * Change only where things sit: the designer's Tidy (mode auto), named
 * positions, sections and swimlanes. Every other part of the draft is saved
 * byte for byte as it was.
 */
export async function layoutWorkflowDraft(ctx: ServiceContext, workflowId: string, input: WorkflowLayoutInput & Expected) {
  const draft = await loadWorkflowDraft(ctx, workflowId)
  assertFresh(draft, input.expected_updated_at)
  const laid = asValidation(() => applyWorkflowLayout({
    nodes: (draft.nodes ?? []) as WorkflowNode[],
    edges: draft.edges ?? [],
    swimlanes: lanesOf(draft.swimlanes),
  }, input))
  const saved = await updateWorkflow(ctx, workflowId, { nodes: laid.nodes, layout: 'keep', ...(input.mode === 'auto' || input.swimlanes?.length ? { swimlanes: laid.swimlanes } : {}) }, { expectedUpdatedAt: draft.updated_at, skipWarnings: true })
  return {
    workflow_id: workflowId,
    changed: saved.changed,
    updated_at: saved.updated_at ?? draft.updated_at,
    ...laid.summary,
    readability: readabilityOf({ ...draft, nodes: laid.nodes }).filter((c) => ['no_sections', 'overlapping_nodes'].includes(c.code)),
    note: 'Saved to the draft (positions and groups only); runs keep using the published version until it is published.',
  }
}

/**
 * Edit steps and connections by id. The resulting graph is validated as a
 * full save would be (unique ids, every edge on known steps, middleware
 * rules, restricted objects): a failing op or check saves nothing.
 * `tidy` re-lays the canvas afterwards (mode auto).
 */
export async function patchWorkflowDraft(ctx: ServiceContext, workflowId: string, input: { ops: WorkflowPatchOp[]; tidy?: boolean } & Expected) {
  const draft = await loadWorkflowDraft(ctx, workflowId)
  assertFresh(draft, input.expected_updated_at)
  const nodes = (draft.nodes ?? []) as WorkflowNode[]
  const patched = asValidation(() => applyWorkflowPatch({
    name: draft.name, description: draft.description ?? null, trigger_type: draft.trigger_type,
    nodes, edges: draft.edges ?? [], swimlanes: lanesOf(draft.swimlanes),
  }, input.ops))
  let outNodes = patched.nodes
  let lanes: WorkflowSwimlane[] | undefined
  if (input.tidy) {
    const laid = asValidation(() => applyWorkflowLayout({ nodes: outNodes, edges: patched.edges, swimlanes: lanesOf(draft.swimlanes) }, { mode: 'auto' }))
    outNodes = laid.nodes
    lanes = laid.swimlanes
    patched.applied.push('Tidied the layout')
  } else if (patched.added_node_ids.length) {
    // New steps sent without a position that land on another card: a messy draft is tidied, otherwise only they move.
    const explicit = new Set(input.ops.flatMap((op) => {
      const node = (op as { node?: { id?: string; position?: unknown } }).node
      return node?.id && node.position ? [node.id] : []
    }))
    const loose = patched.added_node_ids.filter((id) => !explicit.has(id))
    const overlapping = new Set(assessWorkflowLayout(outNodes).overlapping)
    const unplaced = loose.filter((id) => overlapping.has(id))
    if (unplaced.length) {
      const laid = autoLayoutWorkflow({ nodes: outNodes, edges: patched.edges, swimlanes: lanesOf(draft.swimlanes), unplaced })
      outNodes = laid.nodes
      if (laid.outcome === 'tidied') { lanes = laid.swimlanes; patched.applied.push(`Tidied the layout (${laid.reason})`) }
      else if (laid.outcome === 'placed') patched.applied.push(`Placed ${unplaced.length} new step${unplaced.length === 1 ? '' : 's'} clear of the others`)
    }
  }
  const saved = await updateWorkflow(ctx, workflowId, {
    layout: 'keep',
    nodes: outNodes,
    edges: patched.edges,
    ...(lanes ? { swimlanes: lanes } : {}),
    ...(patched.name !== draft.name ? { name: patched.name } : {}),
    ...(patched.description !== (draft.description ?? null) ? { description: patched.description } : {}),
  }, { expectedUpdatedAt: draft.updated_at })

  // Step problems (what publish blocks on) of the steps this patch added or changed.
  const touched = new Set(patched.touched_node_ids)
  const stepProblems = validateWorkflow(outNodes, draft.trigger_type).nodeErrors
    .filter((n) => touched.has(n.nodeId))
    .map((n) => ({ node_id: n.nodeId, node_label: n.nodeLabel, errors: n.errors }))
  const warnings = saved.warnings.filter((w) => w.severity !== 'info')
  const mine = warnings.filter((w) => touched.has(w.node_id))
  const elsewhere = warnings.length - mine.length
  return {
    workflow_id: workflowId,
    changed: saved.changed,
    updated_at: saved.updated_at ?? draft.updated_at,
    applied: patched.applied,
    ...(patched.added_node_ids.length ? { added_node_ids: patched.added_node_ids } : {}),
    node_count: outNodes.filter((n) => n.type !== 'section_group').length,
    edge_count: patched.edges.length,
    ...(stepProblems.length ? { step_problems: stepProblems } : {}),
    warnings: mine.slice(0, 20),
    ...(elsewhere > 0 ? { other_warnings: elsewhere } : {}),
    ...(saved.readability?.length ? { readability: saved.readability.slice(0, 15) } : {}),
    note: 'Saved to the draft; runs keep using the published version until it is published.' + (stepProblems.length || mine.length ? ' Fix step_problems / warnings with another workflows_patch.' : ''),
  }
}
