'use client'

/**
 * "New reference" (R2, P2): request → test → pick the JSON level → pick
 * columns → save. Saves a CUSTOM reference whose rows_path is the chosen
 * level and whose columns are the picked fields (lib/integrations/
 * new-reference). Opened from the References tab (choose the integration),
 * an integration's References step, or a Test dialog's "Create reference
 * from these rows" (starts at the level with the test's rows). Existing
 * references are never changed.
 */

import { useMemo, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { FlaskConical, Save } from 'lucide-react'
import { serverRead } from '@/lib/server-read'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { Field } from '@/components/ui/field'
import { InlineNotice } from '@/components/ui/inline-notice'
import { Dialog as UIDialog, DialogBody, DialogContent, DialogFooter } from '@/components/ui/dialog'
import { ResultView } from '@/components/integrations/result-view'
import { ColumnPicker, LevelPicker } from '@/components/integrations/column-picker'
import { createCustomReference } from '@/app/actions/integration-references'
import { defaultColumns, levelFields, suggestLevel, type PickedColumn } from '@/lib/data-sources/result-table'
import { responseView } from '@/lib/data-sources/api-rows'
import {
  WIZARD_INPUT_TYPES, collectionPickerInput, declaredInput, defaultPaging, endpointInputs, firstItemDefault, levelPaging, levelSummary, normalizeEndpointPath, projectRows, readsOnly, recordAt, storableColumns,
  suggestReferenceName, wizardCustomConfig, wizardInputs, wizardSourcePayload,
  type WizardPaging, type WizardSource,
} from '@/lib/integrations/new-reference'
import { CUSTOM_LIMITS } from '@/lib/custom-references/types'

/* eslint-disable @typescript-eslint/no-explicit-any -- API responses */

interface Sources {
  integration: { id: string; name: string; type: string }
  database: boolean
  references: Array<{ id: string; name: string; method: string; path_template: string; inputs: any[] }>
  templates: Array<{ key: string; name: string; method: string; path_template: string; inputs: any[] }>
  operations: Array<{ key: string; name: string; method: string; path_template: string; inputs: any[] }>
}

export interface NewReferenceWizardProps {
  /** The integration (null = choose one from `integrations`). */
  integrationId?: string | null
  integrations?: Array<{ id: string; name: string }>
  /** "Create reference from these rows": start from a reference's test. */
  initial?: { referenceId: string; rowsPath?: string | null; sample?: unknown; inputs?: Record<string, string> }
  onClose: () => void
  onSaved: (id: string, name: string) => void
}

type Step = 'request' | 'level' | 'columns' | 'save'
const STEPS: Array<{ id: Step; label: string }> = [
  { id: 'request', label: '1. Request' }, { id: 'level', label: '2. Pick the level' }, { id: 'columns', label: '3. Columns' }, { id: 'save', label: '4. Name and save' },
]

export function NewReferenceWizard({ integrationId: fixedIntegration, integrations = [], initial, onClose, onSaved }: NewReferenceWizardProps) {
  const [integrationId, setIntegrationId] = useState<string>(fixedIntegration ?? (integrations.length === 1 ? integrations[0].id : ''))
  const { data: sources, isLoading } = useQuery({
    queryKey: ['custom-reference-sources', integrationId],
    queryFn: async () => (await serverRead('integrations.customReferenceSources', { integrationId })).data as Sources,
    enabled: Boolean(integrationId),
  })
  const [choice, setChoice] = useState(initial ? `ref:${initial.referenceId}` : '')
  const [endpoint, setEndpoint] = useState({ method: 'GET', path_template: '' })
  const [samples, setSamples] = useState<Record<string, string>>(initial?.inputs ?? {})
  const [step, setStep] = useState<Step>(initial?.sample !== undefined ? 'level' : 'request')
  const [sample, setSample] = useState<unknown>(initial?.sample)
  const [sourceModel, setSourceModel] = useState<unknown>(undefined)
  const [level, setLevelState] = useState<string>(initial?.rowsPath ?? (initial?.sample !== undefined ? suggestLevel(initial.sample) : ''))
  // A list level returned as one record (its first item): a Read reference.
  const [firstItem, setFirstItem] = useState(() => initial?.sample !== undefined ? firstItemDefault(initial.sample, initial?.rowsPath ?? suggestLevel(initial.sample)) : false)
  // Query / header parameters added for an address (endpoint): inputs of the new reference.
  const [params, setParams] = useState<Array<{ name: string; type: string; location: 'query' | 'header'; required: boolean }>>([])
  const [columns, setColumns] = useState<PickedColumn[] | null>(null)
  const [paging, setPaging] = useState<WizardPaging | null>(null)
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [busy, setBusy] = useState<null | 'test' | 'save'>(null)
  const [error, setError] = useState<string | null>(null)

  const source: WizardSource | null = useMemo(() => {
    if (!sources) return null
    if (choice.startsWith('ref:')) { const r = sources.references.find((x) => x.id === choice.slice(4)); return r ? { kind: 'reference', id: r.id, name: r.name, method: r.method, inputs: r.inputs } : null }
    if (choice.startsWith('tpl:')) { const t = sources.templates.find((x) => x.key === choice.slice(4)); return t ? { kind: 'template', key: t.key, name: t.name, method: t.method, inputs: t.inputs } : null }
    if (choice.startsWith('op:')) { const o = sources.operations.find((x) => x.key === choice.slice(3)); return o ? { kind: 'openapi', key: o.key, name: o.name, method: o.method, inputs: o.inputs } : null }
    if (choice === 'endpoint' && endpoint.path_template.trim()) {
      const path = normalizeEndpointPath(endpoint.path_template.trim())
      const placeholders = endpointInputs(path)
      const added = params.map(declaredInput).filter((i): i is NonNullable<typeof i> => Boolean(i) && !placeholders.some((p) => p.name === i!.name))
      return { kind: 'endpoint', method: endpoint.method, path_template: path, name: `${endpoint.method} ${path}`, inputs: [...placeholders, ...added] }
    }
    return null
  }, [sources, choice, endpoint, params])
  const sourceName = source ? ('name' in source && source.name ? source.name : 'New reference') : ''
  // Firestore (and any connector with list_collection_ids): offer the collection ids for a collection input.
  const collectionInput = useMemo(() => collectionPickerInput(source, sources?.templates.map((t) => t.key) ?? []), [source, sources])
  const { data: collectionIds } = useQuery({
    queryKey: ['wizard-collection-ids', integrationId],
    enabled: Boolean(collectionInput && integrationId),
    staleTime: 60_000,
    queryFn: async () => {
      const resp = await fetch('/api/integrations/custom-reference-preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ integration_id: integrationId, custom: { version: 1, kind: 'list', source: wizardSourcePayload({ kind: 'template', key: 'list_collection_ids', name: 'List Collections', method: 'GET', inputs: [] }, []), inputs: [], rows_path: '', columns: [] }, inputs: {}, stage: 'source' }),
      })
      const json = await resp.json().catch(() => null)
      const ids = json?.data?.collection_ids
      return Array.isArray(ids) ? ids.filter((x: unknown): x is string => typeof x === 'string') : []
    },
  })
  const method = source?.method ?? 'GET'

  const summary = useMemo(() => levelSummary(sample, level), [sample, level])
  const setLevel = (p: string) => { setLevelState(p); setFirstItem(sample !== undefined ? firstItemDefault(sample, p) : false) }
  const asRecord = summary.kind === 'list' && firstItem
  const kind = asRecord ? 'read' as const : summary.kind
  const record = useMemo(() => (kind === 'read' ? recordAt(sample, level, asRecord) : undefined), [kind, sample, level, asRecord])
  const pagingInfo = useMemo(() => levelPaging(sample, level), [sample, level])
  const fields = useMemo(() => levelFields(sample, level), [sample, level])
  const effectivePaging = paging ?? defaultPaging(pagingInfo)
  const picked = columns ?? defaultColumns(fields, 8)
  const storable = storableColumns(picked)
  const preview = useMemo(() => {
    const rows = projectRows(sample, level, storable, 50, asRecord)
    return kind === 'read' ? rows[0] ?? null : rows
  }, [sample, level, storable, asRecord, kind])

  async function test() {
    if (!source || !integrationId) return
    setBusy('test'); setError(null)
    try {
      const { inputs, params } = wizardInputs(source, samples)
      const resp = await fetch('/api/integrations/custom-reference-preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ integration_id: integrationId, custom: { version: 1, kind: 'list', source: wizardSourcePayload(source, params), inputs, rows_path: '', columns: [] }, inputs: samples, stage: 'source' }),
      })
      const json = await resp.json()
      if (!resp.ok) throw new Error(json?.error ?? `Failed (${resp.status})`)
      if (json.error && !json.source_schema) throw new Error(`The API answered ${json.status}: ${json.error}`)
      const body = json.data && !json.data._truncated ? json.data : responseView(json.source_schema).sample
      if (body === undefined || body === null) throw new Error('The API returned nothing to pick from.')
      setSample(body); setSourceModel(json.source_schema ?? undefined)
      setLevelState(suggestLevel(body)); setFirstItem(firstItemDefault(body, suggestLevel(body))); setColumns(null); setPaging(null)
      setStep('level')
    } catch (e: any) {
      setError(e?.message ?? 'The test failed')
    } finally { setBusy(null) }
  }

  async function save() {
    if (!source || !integrationId) return
    const finalName = (name || suggestReferenceName(sourceName, level)).trim()
    setBusy('save'); setError(null)
    const custom = wizardCustomConfig({ source, samples, level, kind, columns: storable, paging: effectivePaging, pagingSummary: pagingInfo, sourceModel })
    const result = await createCustomReference(integrationId, { name: finalName, description: description.trim() || null, custom })
    setBusy(null)
    if (!result.ok) { setError(result.error); return }
    onSaved(result.data.id, finalName)
  }

  const canNext: Record<Step, boolean> = {
    request: Boolean(source),
    level: sample !== undefined && (kind === 'read' ? record !== null && record !== undefined && typeof record === 'object' : true),
    columns: storable.length > 0 && new Set(storable.map((c) => c.name)).size === storable.length && storable.every((c) => c.name),
    save: true,
  }
  const order = STEPS.map((s) => s.id)
  const go = (d: number) => setStep(order[Math.max(0, Math.min(order.length - 1, order.indexOf(step) + d))])

  return (
    <UIDialog open onOpenChange={(open) => { if (!open) onClose() }}>
      <DialogContent size="wide" title="New reference" description="Call an operation, pick the part of the response you want and the columns to keep. Callers get just those rows." data-testid="new-reference-wizard">
        <DialogBody className="space-y-4">
          <ol className="flex flex-wrap gap-1 text-xs" aria-label="Steps">
            {STEPS.map((s) => (
              <li key={s.id}>
                <span className={cn('rounded-full px-2 py-0.5', step === s.id ? 'bg-primary-wash font-medium text-primary-text' : 'text-fg-muted')} aria-current={step === s.id ? 'step' : undefined}>{s.id === 'columns' && kind === 'read' ? '3. Fields' : s.label}</span>
              </li>
            ))}
          </ol>

          {step === 'request' && (
            <div className="grid items-start gap-x-8 gap-y-3 lg:grid-cols-2" data-wizard-step="request">
              <div className="min-w-0 max-w-[48rem] space-y-3">
              {!fixedIntegration && (
                <Field label="Integration">
                  <Select aria-label="Integration" value={integrationId} onChange={(e) => { setIntegrationId(e.target.value); setChoice('') }}
                    options={[{ value: '', label: integrations.length ? 'Choose an integration…' : 'No integrations yet' }, ...integrations.map((i) => ({ value: i.id, label: i.name }))]} />
                </Field>
              )}
              {integrationId && (
                <Field label="What to call">
                  <select className="h-8 w-full rounded-md border border-border bg-panel px-2 text-ui" value={choice} onChange={(e) => { setChoice(e.target.value); setSample(undefined) }} aria-label="Operation" data-testid="wizard-source">
                    <option value="">{isLoading ? 'Loading…' : 'Choose an operation…'}</option>
                    {!!sources?.references.length && <optgroup label="This integration's references">{sources.references.map((r) => <option key={r.id} value={`ref:${r.id}`}>{r.method} · {r.name}</option>)}</optgroup>}
                    {!!sources?.templates.length && <optgroup label="Connector catalogue">{sources.templates.map((t) => <option key={t.key} value={`tpl:${t.key}`}>{t.method} · {t.name}</option>)}</optgroup>}
                    {!!sources?.operations.length && <optgroup label="Imported API operations">{sources.operations.map((o) => <option key={o.key} value={`op:${o.key}`}>{o.method} · {o.name}</option>)}</optgroup>}
                    {sources && !sources.database && <option value="endpoint">An address on this integration (method + path)…</option>}
                  </select>
                </Field>
              )}
              {sources?.database && <p className="text-xs text-fg-muted">For a database table or view, use “New custom reference” (it builds one SQL query).</p>}
              {choice === 'endpoint' && (
                <div className="flex gap-1.5">
                  <Select size="sm" wrapperClassName="w-24" aria-label="Method" value={endpoint.method} onChange={(e) => setEndpoint({ ...endpoint, method: e.target.value })} options={['GET', 'POST'].map((m) => ({ value: m, label: m }))} />
                  <Input size="sm" wrapperClassName="flex-1" className="font-mono" aria-label="Path" placeholder="/invoices?status={{status}}" value={endpoint.path_template} onChange={(e) => setEndpoint({ ...endpoint, path_template: e.target.value })} />
                </div>
              )}
              {choice === 'endpoint' && (
                <div className="space-y-1.5 rounded-md border border-border-subtle p-2" data-wizard-params>
                  <p className="text-xs font-medium text-fg">Parameters</p>
                  <p className="text-2xs text-fg-muted">Path parameters come from the address (<code className="font-mono">/vendors/{'{id}'}</code>). Add query or header parameters callers give (e.g. <code className="font-mono">email</code>): each becomes an input of the reference.</p>
                  {params.map((p, i) => (
                    <div key={i} className="grid grid-cols-[minmax(0,1fr)_7rem_7rem_auto_auto] items-center gap-1.5" data-wizard-param={p.name}>
                      <Input size="sm" className="font-mono" aria-label="Parameter name" placeholder="name" value={p.name} onChange={(e) => setParams(params.map((x, j) => (j === i ? { ...x, name: e.target.value.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 64) } : x)))} />
                      <Select size="sm" aria-label="Parameter type" value={p.type} onChange={(e) => setParams(params.map((x, j) => (j === i ? { ...x, type: e.target.value } : x)))} options={WIZARD_INPUT_TYPES.map((t) => ({ value: t, label: t }))} />
                      <Select size="sm" aria-label="Sent as" value={p.location} onChange={(e) => setParams(params.map((x, j) => (j === i ? { ...x, location: e.target.value === 'header' ? 'header' : 'query' } : x)))} options={[{ value: 'query', label: 'Query' }, { value: 'header', label: 'Header' }]} />
                      <label className="flex items-center gap-1 text-2xs"><input type="checkbox" checked={p.required} onChange={(e) => setParams(params.map((x, j) => (j === i ? { ...x, required: e.target.checked } : x)))} /> Required</label>
                      <Button size="sm" variant="ghost" onClick={() => setParams(params.filter((_, j) => j !== i))}>Remove</Button>
                    </div>
                  ))}
                  <Button size="sm" variant="secondary" onClick={() => setParams([...params, { name: '', type: 'string', location: 'query', required: false }])} data-add-wizard-param>Add a query or header parameter</Button>
                </div>
              )}
              </div>
              {source && source.inputs.length > 0 && (
                <div className="min-w-0 max-w-[48rem] space-y-1.5">
                  <p className="text-xs font-medium text-fg">Sample values for the test</p>
                  <p className="text-2xs text-fg-muted">Values for the test call. Required inputs and the parameters you added become the new reference’s inputs; for another optional input, a value you type here makes it an input with that default.</p>
                  {source.inputs.slice(0, 30).map((i) => (
                    <label key={i.name} className="grid grid-cols-[10rem_1fr] items-center gap-2 text-xs">
                      <code className="truncate font-mono">{i.name}{i.required ? ' *' : ''}{i.location && i.location !== 'query' ? <span className="text-fg-muted"> · {i.location}</span> : null}</code>
                      <Input size="sm" className="font-mono" value={samples[i.name] ?? ''} placeholder={i.default_value ? String(i.default_value) : i.required ? 'required' : 'optional'} onChange={(e) => setSamples({ ...samples, [i.name]: e.target.value })} {...(i.name === collectionInput && collectionIds?.length ? { list: 'wizard-collection-ids' } : {})} />
                    </label>
                  ))}
                  {collectionInput && !!collectionIds?.length && (
                    <>
                      <datalist id="wizard-collection-ids">{collectionIds.map((id) => <option key={id} value={id} />)}</datalist>
                      <p className="text-2xs text-fg-muted" data-wizard-collections>Collections: {collectionIds.slice(0, 12).join(', ')}{collectionIds.length > 12 ? ' …' : ''}. Pick the <code className="font-mono">rows</code> level for plain rows.</p>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {step === 'level' && sample !== undefined && (
            <div className="grid items-start gap-x-6 gap-y-3 lg:grid-cols-[minmax(18rem,2fr)_minmax(0,3fr)]" data-wizard-step="level">
              <div className="min-w-0 space-y-3">
              <LevelPicker sample={sample} value={level} onChange={(p) => { setLevel(p); setColumns(null); setPaging(null) }} label="Which part of the response should the reference return?" />
              <p className="text-ui text-fg" data-level-summary>This reference will return: <strong>{asRecord ? `the first item of ${level || 'the response'}, as one record` : summary.text}</strong>{kind === 'read' && <span className="text-fg-muted"> (a Read reference: one record, or empty when there is none)</span>}</p>
              {summary.kind === 'list' && (
                <label className="flex items-center gap-2 text-xs" data-first-item>
                  <input type="checkbox" checked={firstItem} onChange={(e) => setFirstItem(e.target.checked)} />
                  Return the first item only, as one record{summary.count === 1 ? ' (this list holds one record)' : ''}
                </label>
              )}
              {kind === 'read' && !(record && typeof record === 'object') && <InlineNotice tone="warning" message="Nothing at this level: pick a list or an object." />}
              {kind === 'list' && (
                <div className="space-y-2 rounded-md border border-border-subtle p-2" data-wizard-paging>
                  <label className="flex items-center gap-2 whitespace-nowrap text-xs">Return up to
                    <span className="w-24 shrink-0"><Input size="sm" inputMode="numeric" aria-label="Most rows returned" value={String(effectivePaging.maxRows)}
                      onChange={(e) => setPaging({ ...effectivePaging, maxRows: Math.min(Number(e.target.value.replace(/\D/g, '')) || 1, CUSTOM_LIMITS.maxRows) })} /></span> rows
                  </label>
                  {pagingInfo.hints.length > 0 && (
                    <>
                      <InlineNotice tone="info" message={`This API pages its results (${pagingInfo.hints.map((h) => h.path).join(', ')}). One call returns one page.`} />
                      <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={effectivePaging.keepMeta} onChange={(e) => setPaging({ ...effectivePaging, keepMeta: e.target.checked })} /> Keep the paging fields next to the rows ({'{ rows, …paging }'})</label>
                      {pagingInfo.nextLink && (
                        <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={effectivePaging.follow} onChange={(e) => setPaging({ ...effectivePaging, follow: e.target.checked })} data-follow-pages />
                          Follow the next-page link (<code className="font-mono">{pagingInfo.nextLink.path}</code>), up to
                          <span className="w-16 shrink-0"><Input size="sm" inputMode="numeric" aria-label="Most pages" value={String(effectivePaging.maxPages)} onChange={(e) => setPaging({ ...effectivePaging, maxPages: Math.min(Number(e.target.value.replace(/\D/g, '')) || 1, CUSTOM_LIMITS.maxPages) })} /></span> pages
                        </label>
                      )}
                      {!pagingInfo.nextLink && pagingInfo.pages && <p className="text-2xs text-fg-muted">The API uses a cursor or page number: in the full editor, turn on Follow pages with its cursor parameter (or map it under “Let the API sort and page”) to page through.</p>}
                    </>
                  )}
                </div>
              )}
              </div>
              <ResultView className="min-w-0" value={sample} rowsPath={asRecord && !level.includes('[]') ? `${level}[0]` : level} onRowsPathChange={(p) => { setLevel(p); setColumns(null); setPaging(null) }} title="Test response" maxHeightClass="max-h-[min(60vh,42rem)]" />
            </div>
          )}

          {step === 'columns' && (
            <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]" data-wizard-step="columns">
              <ColumnPicker groups={[{ fields: fields.map((f) => ({ path: f.path, type: f.type, example: f.example })) }]} value={picked} onChange={setColumns} max={CUSTOM_LIMITS.maxColumns} freeText />
              <ResultView value={preview} title={kind === 'read' ? 'The record callers get' : 'What callers get'} maxHeightClass="max-h-[min(60vh,42rem)]" compact emptyText="Pick at least one field." />
            </div>
          )}

          {step === 'save' && (
            <div className="max-w-[72rem] space-y-3" data-wizard-step="save">
              <div className="grid gap-3 md:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
                <Field label="Name"><Input value={name} placeholder={suggestReferenceName(sourceName, level)} onChange={(e) => setName(e.target.value)} aria-label="Reference name" data-testid="wizard-name" /></Field>
                <Field label="Description" optional><Input value={description} onChange={(e) => setDescription(e.target.value)} aria-label="Description" placeholder="What it returns and when to use it" /></Field>
              </div>
              <p className="text-xs text-fg-muted">{kind === 'list' ? `Returns rows (up to ${effectivePaging.maxRows}) from ${level || 'the response'}` : `Returns one record (${asRecord ? `the first item of ${level}` : level || 'the whole response'}), or empty when there is none`}, with {storable.length} {kind === 'read' ? 'field' : 'column'}{storable.length === 1 ? '' : 's'}: {storable.map((c) => c.name).join(', ')}.</p>
              {source && source.inputs.some((i) => i.required || i.declared || String(samples[i.name] ?? '').trim()) && (
                <p className="text-xs text-fg-muted" data-wizard-inputs>Inputs callers give: {wizardInputs(source, samples).inputs.map((i) => `${i.name}${i.required ? ' (required)' : ''}`).join(', ')}.</p>
              )}
              {readsOnly(method)
                ? <InlineNotice tone="success" message="Read only: usable in reports, app widgets and form data sources." />
                : <InlineNotice tone="warning" message={`Sends a ${method}: treated as a write, so reports and app widgets can’t use it.`} />}
              <p className="text-2xs text-fg-muted">Filters, sort and fixed inputs: open the reference in the full editor after saving.</p>
            </div>
          )}

          {error && <InlineNotice tone="danger" message={error} />}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          {step !== 'request' && <Button variant="secondary" onClick={() => go(-1)}>Back</Button>}
          {step === 'request' && <Button onClick={() => void test()} loading={busy === 'test'} disabled={!canNext.request || busy !== null} leadingIcon={<FlaskConical />} data-testid="wizard-test">Test</Button>}
          {(step === 'level' || step === 'columns') && <Button onClick={() => go(1)} disabled={!canNext[step]} data-testid="wizard-next">Next</Button>}
          {step === 'save' && <Button onClick={() => void save()} loading={busy === 'save'} disabled={busy !== null || !source} leadingIcon={<Save />} data-testid="wizard-save">Save reference</Button>}
        </DialogFooter>
      </DialogContent>
    </UIDialog>
  )
}
