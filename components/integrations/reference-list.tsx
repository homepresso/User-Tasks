'use client'

import { useConfirm } from '@/components/ui/use-confirm'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { SubmitButton } from '@/components/ui/submit-button'
import { useSubmitGuard } from '@/hooks/use-submit-guard'
import { createReference } from '@/app/actions/integration-references'
import { ReferenceBuilder } from './reference-builder'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Plus, ChevronDown, ChevronRight, Bookmark, Play, Loader2, X, Trash2, Map as MapIcon, Copy, Sparkles, Pencil } from 'lucide-react'
import { CustomReferenceBuilder } from './custom-reference/custom-reference-builder'
import { NewReferenceWizard, type NewReferenceWizardProps } from './new-reference-wizard'
import { canCreateFromRows } from '@/lib/integrations/new-reference'
import { CustomReferenceSummary } from './custom-reference/custom-reference-summary'
import { referenceChangesData } from '@/lib/integrations/reference-changes'
import { isCustomReference, isWriteReference } from '@/lib/custom-references/types'
import { WritesDataBadge } from '@/components/integrations/writes-data-badge'
import { duplicateReferenceAsCustom } from '@/app/actions/integration-references'
import { useReferenceDependencies, AssetDependencyDialog } from '@/components/shared/asset-dependencies'
import { deleteReference } from '@/app/actions/integration-references'
import { bulkDeleteWithJob, runInlineJob, useJobs } from '@/components/jobs/jobs-provider'
import { InlineNotice } from '@/components/ui/inline-notice'
import { buildQueuedDeleteNotice, type DeleteNotice } from '@/lib/queued-delete-feedback'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { ResultView } from '@/components/integrations/result-view'

const DB_ICON_MAP: Record<string, { label: string; color: string; bg: string }> = {
  mssql: { label: 'SQL', color: '#CC2927', bg: '#CC292715' },
  postgres: { label: 'PG', color: '#336791', bg: '#33679115' },
  postgresql: { label: 'PG', color: '#336791', bg: '#33679115' },
  mysql: { label: 'MY', color: '#4479A1', bg: '#4479A115' },
  oracle: { label: 'OR', color: '#F80000', bg: '#F8000015' },
  mongodb: { label: 'MG', color: '#47A248', bg: '#47A24815' },
  snowflake: { label: 'SF', color: '#29B5E8', bg: '#29B5E815' },
}

function getDefaultIconForUrl(baseUrl: string): string | null {
  for (const key of Object.keys(DB_ICON_MAP)) {
    if (baseUrl.startsWith(`${key}://`)) return key
  }
  return null
}
import { useRouter } from 'next/navigation'
import { resolveStorageUrl } from "@/lib/storage/refs"

interface Reference {
  id: string
  name: string
  description: string | null
  inputs: any
  outputs: any
  request_config: any
  integration_id?: string
}

/** A method an extension generates for its connection (read-only here; Test runs it through the extension). */
function extensionMeta(ref: Reference): null | { group: string | null; writes: boolean; destructive: boolean; access: string; notes: string[] } {
  const rc = ref.request_config as any
  if (rc?.source !== 'extension') return null
  return { group: rc.group ?? null, writes: Boolean(rc.writes), destructive: Boolean(rc.destructive), access: String(rc.access ?? 'read'), notes: Array.isArray(rc.notes) ? rc.notes : [] }
}

interface ReferenceListProps {
  integrationId: string
  integrationBaseUrl: string
  references: Reference[]
}

export function ReferenceList({ integrationId, integrationBaseUrl, references }: ReferenceListProps) {
  const [confirm, confirmDialog] = useConfirm()
  const [localReferences, setLocalReferences] = useState(references)
  const [adding, setAdding] = useState(false)
  // Synchronous guard: React 19 renders state set inside a form action only
  // when it ends, so a second Create click would otherwise submit again.
  const addGuard = useSubmitGuard()
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [refDepsId, setRefDepsId] = useState<string | null>(null)
  const refDepsRef = references.find(r => r.id === refDepsId)
  const { data: refDeps, isLoading: refDepsLoading } = useReferenceDependencies(refDepsId ?? '')
  const [testingRef, setTestingRef] = useState<string | null>(null)
  const [testInputs, setTestInputs] = useState<Record<string, string>>({})
  const [testResult, setTestResult] = useState<any>(null)
  const [testLoading, setTestLoading] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [bulkDeleting, setBulkDeleting] = useState(false)
  const [bulkTagInput, setBulkTagInput] = useState('')
  const [deleteNotice, setDeleteNotice] = useState<DeleteNotice | null>(null)
  const [confirmState, setConfirmState] = useState<null | { title: string; description: string; action: () => Promise<void> | void }>(null)
  const [confirmBusy, setConfirmBusy] = useState(false)
  const router = useRouter()
  const jobs = useJobs()
  // Custom reference builder: null = closed, 'new' = a new one, else the reference being edited.
  const [builder, setBuilder] = useState<null | 'new' | Reference>(null)
  // "New reference" wizard (request → level → columns); `initial` = from a Test's rows.
  const [wizard, setWizard] = useState<null | { initial?: NewReferenceWizardProps['initial'] }>(null)
  const queryClient = useQueryClient()
  const refreshReferences = () => {
    void queryClient.invalidateQueries({ queryKey: ['integration-references'] })
    void queryClient.invalidateQueries({ queryKey: ['forms-lookup-references'] })
    router.refresh()
  }

  async function duplicateAsCustom(ref: Reference) {
    const result = await duplicateReferenceAsCustom(ref.id)
    if (!result.ok) { setDeleteNotice({ tone: 'error', message: result.error }); return }
    setDeleteNotice({ tone: 'success', message: `Created "${ref.name} (custom)" — open it to pick columns, filters and inputs.` })
    setExpandedId(result.data.id)
    refreshReferences()
  }

  useEffect(() => {
    setLocalReferences(references)
  }, [references])

  const selectable = localReferences.filter(r => !extensionMeta(r))
  const allSelected = selectable.length > 0 && selectable.every(r => selected.has(r.id))

  function toggleSelect(id: string) {
    setSelected(prev => { const next = new Set(prev); next.has(id) ? next.delete(id) : next.add(id); return next })
  }

  function toggleAll() {
    if (allSelected) setSelected(new Set())
    else setSelected(new Set(selectable.map(r => r.id)))
  }

  async function bulkDelete() {
    setConfirmState({
      title: 'Delete references',
      description: `Delete ${selected.size} reference${selected.size !== 1 ? 's' : ''}? This cannot be undone.`,
      action: async () => {
        setBulkDeleting(true)
        const ids = Array.from(selected)
        const previous = localReferences
        setLocalReferences((current) => current.filter((ref) => !ids.includes(ref.id)))
        setSelected(new Set())
        try {
          const result = await bulkDeleteWithJob(jobs, 'reference', ids, () => router.refresh())
          if (!result.background) setDeleteNotice(buildQueuedDeleteNotice({
            queued: result.queued,
            total: ids.length,
            singular: 'reference',
            plural: 'references',
          }))
          router.refresh()
        } catch (error) {
          setLocalReferences(previous)
          setSelected(new Set(ids))
          setDeleteNotice({ tone: 'error', message: error instanceof Error ? error.message : 'Failed to delete selected references' })
          throw error
        } finally {
          setBulkDeleting(false)
        }
      },
    })
  }

  async function bulkAddTag() {
    const tag = bulkTagInput.trim().toLowerCase()
    if (!tag) return
    const outcome = await runInlineJob(jobs, 'references.add_tag', { ids: [...selected], tag }, { onSuccess: () => router.refresh() })
    if (outcome.status === 'failed') {
      setDeleteNotice({ tone: 'error', message: outcome.error })
      return
    }
    setBulkTagInput('')
    setSelected(new Set())
    router.refresh()
  }

  function openTest(ref: Reference) {
    const defaults: Record<string, string> = {}
    for (const inp of (ref.inputs as any[] ?? [])) {
      // A destructive method's confirm is never pre-filled: the person sets it.
      defaults[inp.name] = extensionMeta(ref)?.destructive && inp.name === 'confirm' ? '' : inp.default_value ?? ''
    }
    setTestInputs(defaults)
    setTestResult(null)
    setTestingRef(ref.id)
  }

  async function runTest(ref: Reference) {
    const ext = extensionMeta(ref)
    if (ext) {
      if (ext.writes && !(await confirm({ title: `Run “${ref.name}” for real?`, description: `It changes data${ext.destructive ? ' and is destructive' : ''}. Running the test does it for real with the connection’s account.`, confirmLabel: 'Run test', destructive: true }))) return
      setTestLoading(true)
      setTestResult(null)
      try {
        const inputs = Object.fromEntries(Object.entries(testInputs).filter(([, v]) => v !== ''))
        const resp = await fetch('/api/integrations/test-reference', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ reference_id: ref.id, integration_id: integrationId, inputs, ...(ext.writes ? { confirm_write: true } : {}) }),
        })
        setTestResult(await resp.json())
      } catch (e: any) {
        setTestResult({ error: e.message })
      }
      setTestLoading(false)
      return
    }
    const changes = referenceChangesData(ref)
    if (changes && !(await confirm({ title: `Run “${ref.name}” for real?`, description: `It ${changes === 'destructive' ? 'is destructive (it deletes or changes access)' : 'changes data'}. Running the test does it for real with the integration’s credentials (recorded in the call log; needs Manage references).`, confirmLabel: 'Run test', destructive: true }))) return
    setTestLoading(true)
    setTestResult(null)
    try {
      const resp = await fetch('/api/integrations/test-reference', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reference_id: ref.id,
          inputs: testInputs,
          // A reference without a captured/spec response model gets one from this test.
          capture_schema: changes ? undefined : 'auto',
          // A write reference changes real data: only after the person confirms.
          ...(changes ? { confirm_write: true } : {}),
        }),
      })
      let result = await resp.json()
      // The server found it would change data (by its method / operation): confirm, then run it for real.
      if (resp.status === 409 && result?.code === 'confirm_write' && !changes && await confirm({ title: `Run “${ref.name}” for real?`, description: `${result.error ?? 'It changes data.'} Running the test does it for real (needs Manage references).`, confirmLabel: 'Run test', destructive: true })) {
        const again = await fetch('/api/integrations/test-reference', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ reference_id: ref.id, inputs: testInputs, confirm_write: true }) })
        result = await again.json()
      }
      setTestResult(result)
    } catch (e: any) {
      setTestResult({ error: e.message })
    }
    setTestLoading(false)
  }

  async function handleDelete(refId: string, refName: string) {
    setConfirmState({
      title: 'Delete reference',
      description: `Delete reference "${refName}"? This cannot be undone.`,
      action: async () => {
        const previous = localReferences
        setLocalReferences((current) => current.filter((ref) => ref.id !== refId))
        try {
          await deleteReference(refId)
          setDeleteNotice({ tone: 'success', message: `Reference "${refName}" deleted.` })
          router.refresh()
        } catch (error) {
          setLocalReferences(previous)
          setDeleteNotice({ tone: 'error', message: error instanceof Error ? error.message : `Failed to delete reference "${refName}"` })
          throw error
        }
      },
    })
  }

  async function handleAdd(formData: FormData) {
    await addGuard.run(async () => {
      formData.set('integration_id', integrationId)
      await createReference(formData)
      setAdding(false)
      router.refresh()
    })
  }

  return (
    <div className="space-y-2">
      {deleteNotice && (
        <InlineNotice
          tone={deleteNotice.tone}
          message={deleteNotice.message}
          onDismiss={() => setDeleteNotice(null)}
        />
      )}

      <ConfirmDialog
        open={Boolean(confirmState)}
        onOpenChange={(open) => { if (!open && !confirmBusy) setConfirmState(null) }}
        title={confirmState?.title ?? 'Confirm'}
        description={confirmState?.description ?? ''}
        confirmLabel="Delete"
        destructive
        busy={confirmBusy}
        onConfirm={async () => {
          if (!confirmState) return
          setConfirmBusy(true)
          try {
            await confirmState.action()
            setConfirmState(null)
          } catch {}
          finally {
            setConfirmBusy(false)
          }
        }}
      />

      {/* Bulk actions bar */}
      {localReferences.length > 0 && (
        <div className="flex items-center gap-2">
          <input type="checkbox" checked={allSelected} onChange={toggleAll} className="rounded" />
          <span className="text-2xs text-fg-muted">
            {selected.size > 0 ? `${selected.size} selected` : 'Select all'}
          </span>
          {selected.size > 0 && (
            <>
              <div className="flex-1" />
              {/* Bulk tag */}
              <div className="flex items-center gap-1">
                <input value={bulkTagInput} onChange={e => setBulkTagInput(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') bulkAddTag() }}
                  placeholder="Add tag..."
                  className="rounded border px-2 py-0.5 text-2xs w-24 border-border bg-panel" />
                <button onClick={bulkAddTag} disabled={!bulkTagInput.trim()}
                  className="text-2xs font-medium px-2 py-0.5 rounded hover:opacity-70 disabled:opacity-30 bg-primary-wash text-primary-text">
                  Tag
                </button>
              </div>
              {/* Bulk delete */}
              <button onClick={bulkDelete} disabled={bulkDeleting}
                className="text-2xs font-medium px-2 py-0.5 rounded hover:opacity-70 flex items-center gap-1"
                style={{ backgroundColor: 'var(--status-danger-bg)', color: 'var(--theme-danger)' }}>
                <Trash2 size={10} /> {bulkDeleting ? 'Deleting...' : `Delete (${selected.size})`}
              </button>
              <button onClick={() => setSelected(new Set())} className="text-2xs hover:opacity-70 text-fg-muted">
                Clear
              </button>
            </>
          )}
        </div>
      )}

      {localReferences.map((ref, index) => {
        const ext = extensionMeta(ref)
        const prevGroup = index > 0 ? extensionMeta(localReferences[index - 1])?.group ?? null : null
        const groupHeading = ext?.group && ext.group !== prevGroup ? ext.group : null
        const rc = ref.request_config as any
        const sql = (rc?.path_template ?? '').trim()
        const method = (rc?.method ?? '').toUpperCase()
        const refIcon = resolveStorageUrl(rc?.icon_url) || getDefaultIconForUrl(integrationBaseUrl)
        const dbType = method === 'EXEC' || /^\s*EXEC\b/i.test(sql) ? 'procedure'
          : /^\s*(SELECT|INSERT|UPDATE|DELETE)\b/i.test(sql) ? 'table'
          : null
        const badgeConfig: Record<string, { label: string; color: string; bg: string }> = {
          procedure: { label: 'Stored Proc', color: 'var(--theme-chart-6-text)', bg: 'color-mix(in srgb, var(--theme-chart-6) 10%, transparent)' },
          table: { label: 'Table', color: 'var(--theme-chart-3-text)', bg: 'color-mix(in srgb, var(--theme-chart-3) 10%, transparent)' },
        }
        const badge = dbType ? badgeConfig[dbType] : null

        return (
        <div key={ref.id}>
        {groupHeading && <h4 className="text-2xs font-semibold uppercase tracking-wider text-fg-muted pt-3 pb-1" data-testid="reference-group">{groupHeading}</h4>}
        <div className="rounded-lg border" data-testid={ext ? 'extension-reference' : undefined} style={{
          borderColor: selected.has(ref.id) ? 'var(--theme-primary)' : 'var(--theme-surface-border)',
          backgroundColor: selected.has(ref.id) ? 'var(--theme-primary-light)' : undefined,
        }}>
          <div className="flex items-center gap-2 px-3 py-2.5 text-sm">
            {ext ? <span className="w-[13px] shrink-0" /> : <input type="checkbox" checked={selected.has(ref.id)} onChange={() => toggleSelect(ref.id)}
              onClick={e => e.stopPropagation()} className="rounded shrink-0" />}
            <button
              className="flex items-center gap-2 flex-1 text-left"
              onClick={() => setExpandedId(expandedId === ref.id ? null : ref.id)}
            >
              {expandedId === ref.id ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              {rc?.icon_url ? (
                <img src={resolveStorageUrl(rc.icon_url)} alt="" className="w-5 h-5 rounded object-contain shrink-0" />
              ) : refIcon && DB_ICON_MAP[refIcon] ? (
                <span className="w-5 h-5 rounded flex items-center justify-center text-2xs font-bold shrink-0"
                  style={{ backgroundColor: DB_ICON_MAP[refIcon].bg, color: DB_ICON_MAP[refIcon].color }}>
                  {DB_ICON_MAP[refIcon].label}
                </span>
              ) : (
                <Bookmark size={14} className="text-primary-text" />
              )}
              <span className="font-medium flex-1">{ref.name}</span>
              {isCustomReference(ref) && (
                <span className="text-2xs font-semibold px-1.5 py-0.5 rounded-full shrink-0 inline-flex items-center gap-0.5" data-testid="custom-badge"
                  style={{ backgroundColor: 'var(--theme-primary-light)', color: 'var(--theme-primary-text)' }}>
                  <Sparkles size={8} /> Custom
                </span>
              )}
              {(isWriteReference(ref) || ext?.writes) && <WritesDataBadge className="shrink-0" />}
              {ext?.destructive && (
                <span className="text-2xs font-semibold px-1.5 py-0.5 rounded-full shrink-0" data-testid="destructive-badge"
                  style={{ backgroundColor: 'var(--status-danger-bg)', color: 'var(--theme-danger)' }}>Needs confirm</span>
              )}
              {ext?.access === 'manage' && (
                <span className="text-2xs font-semibold px-1.5 py-0.5 rounded-full shrink-0"
                  style={{ backgroundColor: 'color-mix(in srgb, var(--theme-warning) 12%, transparent)', color: 'var(--theme-warning)' }}>Manage</span>
              )}
              {ext && <span className="text-2xs font-mono shrink-0 text-fg-muted">{String(rc?.method ?? '')}</span>}
              {badge && (
                <span className="text-2xs font-semibold px-1.5 py-0.5 rounded-full shrink-0"
                  style={{ backgroundColor: badge.bg, color: badge.color }}>
                  {badge.label}
                </span>
              )}
              <span className="text-2xs shrink-0 text-fg-muted">
                {(ref.inputs as any[])?.length ?? 0} in · {(ref.outputs as any[])?.length ?? 0} out
              </span>
            </button>
            <button
              onClick={(e) => { e.stopPropagation(); openTest(ref) }}
              className="p-1.5 rounded-lg hover:opacity-80 transition-colors shrink-0 text-primary-text bg-primary-wash"
              title="Test reference"
            >
              <Play size={12} />
            </button>
            {ext ? null : isCustomReference(ref) ? (
              <button
                onClick={(e) => { e.stopPropagation(); setBuilder(ref) }}
                className="p-1.5 rounded-lg hover:opacity-80 transition-colors shrink-0 text-fg-muted"
                title="Edit custom reference"
                data-testid="edit-custom-reference"
              >
                <Pencil size={12} />
              </button>
            ) : (
              <button
                onClick={(e) => { e.stopPropagation(); void duplicateAsCustom(ref) }}
                className="p-1.5 rounded-lg hover:opacity-80 transition-colors shrink-0 text-fg-muted"
                title="Duplicate as custom — pick columns, filters and inputs"
                data-testid="duplicate-as-custom"
              >
                <Copy size={12} />
              </button>
            )}
            {!ext && <button
              onClick={(e) => { e.stopPropagation(); setRefDepsId(ref.id) }}
              className="p-1.5 rounded-lg hover:opacity-80 transition-colors shrink-0 text-fg-muted"
              title="Dependency map"
            >
              <MapIcon size={12} />
            </button>}
            {!ext && <button
              onClick={(e) => { e.stopPropagation(); handleDelete(ref.id, ref.name) }}
              className="p-1.5 rounded-lg hover:opacity-80 transition-colors shrink-0 hover:text-[color:var(--theme-danger)] text-fg-muted"
              title="Delete reference"
            >
              <Trash2 size={12} />
            </button>}
          </div>

          {expandedId === ref.id && (
            <div className="px-3 pb-3" style={{ borderTop: '1px solid var(--theme-surface-border)' }}>
              {ext ? (
                <div className="pt-2 space-y-2 text-xs" data-testid="extension-reference-detail">
                  <div className="font-mono text-2xs text-fg-muted">{String(rc?.method ?? '')} {integrationBaseUrl}{String(rc?.path_template ?? '')}</div>
                  {ref.description && <p>{ref.description}</p>}
                  {ext.notes.length > 0 && <ul className="list-disc pl-4 text-fg-muted">{ext.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>}
                  {(ref.inputs as any[])?.length > 0 && (
                    <table className="w-full text-2xs"><tbody>
                      {(ref.inputs as any[]).map((inp: any) => (
                        <tr key={inp.name} className="align-top"><td className="pr-2 font-mono text-primary-text">{inp.name}</td><td className="pr-2 text-fg-muted">{inp.type}{inp.required ? ', required' : ''}</td><td>{inp.description}</td></tr>
                      ))}
                    </tbody></table>
                  )}
                  <p className="text-2xs text-fg-muted">Generated by the extension from the connected system; it updates when the source changes.</p>
                </div>
              ) : isCustomReference(ref)
                ? <CustomReferenceSummary reference={ref} onEdit={() => setBuilder(ref)} />
                : <ReferenceBuilder reference={{ ...ref, integration_id: integrationId }} integrationBaseUrl={integrationBaseUrl} />}
            </div>
          )}
        </div>
        </div>
        )
      })}

      {/* Quick Test Dialog */}
      {testingRef && (() => {
        const ref = localReferences.find(r => r.id === testingRef)
        if (!ref) return null
        const inputs = (ref.inputs as any[]) ?? []
        const config = ref.request_config as any
        const methodColors: Record<string, string> = { GET: 'var(--theme-success)', POST: 'var(--status-info)', PUT: 'var(--theme-warning)', DELETE: 'var(--theme-danger)', PATCH: 'var(--theme-chart-6)' }

        return (
          <Dialog open onOpenChange={(open) => { if (!open) setTestingRef(null) }}>
            <DialogContent size="wide" className="rounded-2xl" aria-describedby={undefined}>
              {confirmDialog}
              {/* Header */}
              <div className="flex items-center justify-between px-5 py-3" style={{ borderBottom: '1px solid var(--theme-surface-border)' }}>
                <div className="flex items-center gap-2">
                  <Play size={14} className="text-primary-text" aria-hidden="true" />
                  <DialogTitle className="text-sm font-semibold">Test: {ref.name}</DialogTitle>
                  <span className="text-2xs font-bold px-1.5 py-0.5 rounded"
                    style={{ color: methodColors[config?.method] ?? 'var(--theme-muted-text)', backgroundColor: `color-mix(in srgb, ${methodColors[config?.method] ?? 'var(--theme-muted-text)'} 8%, transparent)` }}>
                    {config?.method ?? 'GET'}
                  </span>
                </div>
                <button type="button" onClick={() => setTestingRef(null)} aria-label="Close" className="p-1 rounded hover:opacity-70 text-fg-muted">
                  <X size={16} />
                </button>
              </div>

              <div className="grid min-h-0 flex-1 items-start gap-5 overflow-y-auto p-5 lg:grid-cols-[minmax(18rem,26rem)_minmax(0,1fr)]">
              <div className="min-w-0 space-y-4">
                {/* URL preview */}
                <div className="text-2xs font-mono px-2.5 py-1.5 rounded-lg overflow-x-auto bg-bg text-fg-muted">
                  {integrationBaseUrl}{config?.path_template ?? ''}
                </div>
                {extensionMeta(ref)?.destructive && (
                  <div className="text-xs p-2.5 rounded-lg" data-testid="destructive-notice" style={{ backgroundColor: 'var(--status-danger-bg)', color: 'var(--theme-danger)' }}>
                    Destructive operation: it runs only with <code className="font-mono">confirm</code> set to <code className="font-mono">true</code>.
                  </div>
                )}
                {(extensionMeta(ref)?.notes.length ?? 0) > 0 && (
                  <ul className="text-2xs list-disc pl-4 text-fg-muted">{extensionMeta(ref)!.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
                )}

                {/* Inputs */}
                {inputs.length > 0 && (
                  <div className="space-y-2">
                    <h4 className="text-xs font-semibold uppercase tracking-wider text-fg-muted">Inputs</h4>
                    {inputs.map((inp: any, idx: number) => (
                      <div key={inp.id ?? `${inp.name}-${idx}`}>
                        <label className="flex items-center gap-1 text-xs font-medium mb-1">
                          <code className="font-mono text-primary-text">{inp.name}</code>
                          <span className="text-2xs text-fg-muted">({inp.type})</span>
                          {inp.required && <span className="text-2xs text-[color:var(--theme-danger)]">required</span>}
                          {extensionMeta(ref) && inp.description && <span className="text-2xs text-fg-muted truncate">— {inp.description}</span>}
                        </label>
                        <Input
                          value={testInputs[inp.name] ?? ''}
                          onChange={e => setTestInputs(p => ({ ...p, [inp.name]: e.target.value }))}
                          placeholder={extensionMeta(ref)?.destructive && inp.name === 'confirm' ? 'true' : inp.default_value || inp.name}
                          className="!text-xs font-mono"
                        />
                      </div>
                    ))}
                  </div>
                )}

                {/* Run button */}
                <Button size="sm" onClick={() => runTest(ref)} disabled={testLoading} className="gap-1.5">
                  {testLoading ? <Loader2 size={14} className="animate-spin" /> : <Play size={14} />}
                  {testLoading ? 'Running...' : 'Execute'}
                </Button>

              </div>
                {/* Result */}
                {testResult ? (
                  <div className="min-w-0 space-y-2">
                    <h4 className="text-xs font-semibold uppercase tracking-wider flex items-center gap-2 text-fg-muted">
                      Response
                      {testResult.status && (
                        <span className="text-2xs font-mono px-1.5 py-0.5 rounded"
                          style={{
                            backgroundColor: testResult.status < 300 ? 'color-mix(in srgb, var(--theme-success) 8%, transparent)' : 'color-mix(in srgb, var(--theme-danger) 8%, transparent)',
                            color: testResult.status < 300 ? 'var(--theme-success)' : 'var(--theme-danger)',
                          }}>
                          {testResult.status}
                        </span>
                      )}
                    </h4>
                    {testResult.error ? (
                      <InlineNotice tone="danger" title={testResult.status ? `HTTP ${testResult.status}` : 'The test failed'} message={String(testResult.error)} />
                    ) : (
                      <ResultView value={testResult.data} title={null} maxHeightClass="max-h-[min(60vh,40rem)]" data-testid="ref-list-test-result"
                        actions={(table) => canCreateFromRows(ref, testResult.data) ? (
                          <Button size="sm" variant="outline" onClick={() => setWizard({ initial: { referenceId: ref.id, rowsPath: table.rowsPath, sample: testResult.data, inputs: testInputs } })} data-create-from-rows>{table.mode === 'record' ? 'Create reference from this record' : 'Create reference from these rows'}</Button>
                        ) : null} />
                    )}
                  </div>
                ) : <p className="text-ui text-fg-muted lg:pt-1">Execute the reference to see its response here.</p>}
              </div>
            </DialogContent>
          </Dialog>
        )
      })()}

      {adding ? (
        <form action={handleAdd} className="flex gap-2 p-2 rounded-lg" style={{ border: '1px dashed var(--theme-surface-border)' }}>
          <Input name="name" required placeholder="Reference name" className="flex-1" />
          <Input name="description" placeholder="Description" className="flex-1" />
          <SubmitButton size="sm">Create</SubmitButton>
          <Button type="button" variant="ghost" size="sm" onClick={() => setAdding(false)}>Cancel</Button>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" onClick={() => setWizard({})} className="flex-1" data-testid="new-reference">
            <Plus size={14} className="mr-1" /> New reference
          </Button>
          <details className="relative">
            <summary className="flex h-8 cursor-pointer list-none items-center rounded-md border border-border px-3 text-xs text-fg-muted hover:text-fg">Advanced ▾</summary>
            <div className="absolute right-0 z-10 mt-1 flex w-56 flex-col gap-1 rounded-md border border-border bg-panel p-1 shadow-md">
              <Button variant="ghost" size="sm" onClick={() => setBuilder('new')} className="justify-start" data-testid="new-custom-reference">
                <Sparkles size={14} className="mr-1" /> New custom reference
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setAdding(true)} className="justify-start">
                <Plus size={14} className="mr-1" /> Add raw reference
              </Button>
            </div>
          </details>
        </div>
      )}

      {wizard && (
        <NewReferenceWizard
          integrationId={integrationId}
          initial={wizard.initial}
          onClose={() => setWizard(null)}
          onSaved={(id, name) => { setWizard(null); setTestingRef(null); setExpandedId(id); setDeleteNotice({ tone: 'success', message: `Created "${name}".` }); refreshReferences() }}
        />
      )}

      {builder && (
        <CustomReferenceBuilder
          integrationId={integrationId}
          reference={builder === 'new' ? null : builder}
          onClose={() => setBuilder(null)}
          onSaved={(id) => { setBuilder(null); setExpandedId(id); refreshReferences() }}
        />
      )}

      <AssetDependencyDialog
        open={refDepsId !== null}
        onOpenChange={(open) => { if (!open) setRefDepsId(null) }}
        title={refDepsRef?.name ?? ''}
        subtitle="API Reference"
        deps={refDeps}
        loading={refDepsLoading}
      />
    </div>
  )
}
