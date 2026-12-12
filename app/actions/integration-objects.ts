'use server'

import type { ActionResult } from '@/lib/action-result'
import { runAction } from '@/lib/actions/run-action'
import { fromSession } from '@/lib/services/context'
import * as objects from '@/lib/services/objects'

/*
 * Composite objects from the integrations view: create, edit, test, delete
 * and generate references, through lib/services/objects — the same code
 * /api/v1/objects, the MCP tools and the CLI use, which also checks the
 * permissions, writes the audit entries and queues the GitHub-sync changes.
 */

type SourcesInput = objects.ObjectSourceInput[]

export async function createIntegrationObject(input: { name: string; description?: string | null; sources: SourcesInput } & objects.ObjectShapeInput): Promise<ActionResult<{ id: string; name: string }>> {
  return runAction('createIntegrationObject', 'Could not create the object.', async () => {
    const result = await objects.createObject(await fromSession(), input)
    return result.object
  })
}

export async function updateIntegrationObject(objectId: string, input: { name?: string; description?: string | null; sources?: SourcesInput } & objects.ObjectShapeInput): Promise<ActionResult<{ id: string; name: string; changed: boolean }>> {
  return runAction('updateIntegrationObject', 'Could not save the object.', async () => {
    const result = await objects.updateObject(await fromSession(), objectId, input)
    return { id: result.id, name: result.name, changed: result.changed }
  })
}

/** Run a saved object, or the builder's unsaved sources (with or without an object id), with sample inputs. */
export async function testIntegrationObject(input: { objectId?: string | null; sources?: SourcesInput; inputs?: Record<string, unknown> } & objects.ObjectShapeInput): Promise<ActionResult<Awaited<ReturnType<typeof objects.testObject>>>> {
  return runAction('testIntegrationObject', 'Could not test the object.', async () =>
    objects.testObject(await fromSession(), input.objectId ?? null, { sources: input.sources, inputs: input.inputs, shape: input.shape, columns: input.columns, levels: input.levels }))
}

export async function deleteIntegrationObject(objectId: string): Promise<ActionResult<{ deleted_reference_count: number }>> {
  return runAction('deleteIntegrationObject', 'Could not delete the object.', async () => {
    const { deleted_reference_count } = await objects.deleteObject(await fromSession(), objectId)
    return { deleted_reference_count }
  })
}

export async function generateIntegrationObjectReferences(objectId: string): Promise<ActionResult<{ created: number; updated: number }>> {
  return runAction('generateIntegrationObjectReferences', 'Could not generate the references.', async () => {
    const { created, updated } = await objects.generateObjectReferences(await fromSession(), objectId)
    return { created, updated }
  })
}
