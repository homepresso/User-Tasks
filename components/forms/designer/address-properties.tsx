'use client'

import type { DesignerField } from '@/lib/forms/designer-state'
import { ADDRESS_PART_LABELS, ADDRESS_PARTS, parseCountryList, type AddressPart } from '@/lib/address/types'
import type { AddressFieldConfig } from '@/lib/forms/address-field'
import { DISPLAY_FIELD_TYPES } from '@/lib/task-field-schema'
import { useAddressConnectors } from '@/components/address/use-address-connectors'
import { designerInputClass as inputClass } from './designer-controls'

/** Inspector section of the Address autocomplete field: connector, countries, manual entry, output, fill other fields, public links. */
export function AddressProperties({ field, fields, onPatch }: {
  field: DesignerField
  fields: DesignerField[]
  onPatch: (config: AddressFieldConfig, tag?: string) => void
}) {
  const config = field.address ?? {}
  const id = (name: string) => `addrp-${field._id}-${name}`
  const set = (patch: Partial<AddressFieldConfig>, tag?: string) => {
    const next: AddressFieldConfig = { ...config, ...patch }
    for (const k of Object.keys(next) as Array<keyof AddressFieldConfig>) if (next[k] === undefined) delete next[k]
    onPatch(next, tag)
  }
  const connectors = useAddressConnectors()
  const targets = fields.filter((f) => f._id !== field._id && !DISPLAY_FIELD_TYPES.has(f.type) && ['text', 'textarea', 'number', 'choice', 'label'].includes(f.type))
  const setFill = (part: AddressPart, key: string) => {
    const fill = { ...(config.fill ?? {}) }
    if (key) fill[part] = key
    else delete fill[part]
    set({ fill: Object.keys(fill).length ? fill : undefined })
  }
  const list = connectors.data ?? []
  return (
    <fieldset className="space-y-2 border-t pt-3 border-border" data-testid="address-properties">
      <legend className="pr-2 text-2xs font-semibold text-fg-muted">Address autocomplete</legend>
      <div>
        <label htmlFor={id('connector')} className="mb-0.5 block text-2xs font-medium text-fg-muted">Map connector</label>
        <select id={id('connector')} className={inputClass} value={config.connector_id ?? ''} onChange={(e) => set({ connector_id: e.target.value || undefined })}>
          <option value="">Choose…</option>
          {config.connector_id && !list.some((c) => c.id === config.connector_id) && <option value={config.connector_id}>{connectors.isLoading ? 'Loading…' : 'A connector you can\'t see (or deleted)'}</option>}
          {list.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.provider === 'google' ? 'Google Maps' : 'Azure Maps'}){c.is_enabled ? '' : ' — off'}</option>)}
        </select>
        <p className="mt-1 text-2xs text-fg-muted">
          {connectors.isError ? 'Could not load map connectors.' : !connectors.isLoading && !list.length ? 'No map connector yet: add Google Maps Platform or Azure Maps under Integrations → Connectors.' : 'Suggestions come from this connector; its key stays on the server.'}
        </p>
      </div>
      <div>
        <label htmlFor={id('countries')} className="mb-0.5 block text-2xs font-medium text-fg-muted">Countries</label>
        <input id={id('countries')} className={inputClass} placeholder="e.g. US, CA (empty: the connector's setting)" defaultValue={(config.countries ?? []).join(', ')}
          onBlur={(e) => { const c = parseCountryList(e.target.value); set({ countries: c.length ? c : undefined }) }} />
      </div>
      <label className="flex items-center gap-1.5 text-2xs">
        <input className="accent-primary" type="checkbox" checked={config.allow_manual !== false} onChange={(e) => set({ allow_manual: e.target.checked ? undefined : false })} />
        Allow typing an address that isn&apos;t a suggestion
      </label>
      <div>
        <label htmlFor={id('output')} className="mb-0.5 block text-2xs font-medium text-fg-muted">Value for workflows</label>
        <select id={id('output')} className={inputClass} value={config.output ?? 'formatted'} onChange={(e) => set({ output: e.target.value === 'structured' ? 'structured' : undefined })}>
          <option value="formatted">Formatted address (text)</option>
          <option value="structured">Address object (line1, city, postcode, lat, lng…)</option>
        </select>
        <p className="mt-1 text-2xs text-fg-muted">The picked address is always kept as <code>{`${field.key}_address`}</code> too (e.g. <code>{`{{task_data.${field.key}_address.city}}`}</code>).</p>
      </div>
      <details className="text-2xs">
        <summary className="cursor-pointer font-medium text-fg-muted">Fill other fields when an address is picked</summary>
        <div className="mt-2 space-y-1.5">
          {ADDRESS_PARTS.filter((p) => p !== 'formatted').map((part) => (
            <div key={part} className="flex items-center gap-2">
              <label htmlFor={id(`fill-${part}`)} className="w-28 shrink-0 text-fg-muted">{ADDRESS_PART_LABELS[part]}</label>
              <select id={id(`fill-${part}`)} className={inputClass} value={config.fill?.[part] ?? ''} onChange={(e) => setFill(part, e.target.value)}>
                <option value="">—</option>
                {config.fill?.[part] && !targets.some((f) => f.key === config.fill?.[part]) && <option value={config.fill[part]}>{config.fill[part]} (missing)</option>}
                {targets.map((f) => <option key={f._id} value={f.key}>{f.label || f.key}</option>)}
              </select>
            </div>
          ))}
        </div>
      </details>
      <label className="flex items-center gap-1.5 text-2xs">
        <input className="accent-primary" type="checkbox" checked={config.public_lookup === true} onChange={(e) => set({ public_lookup: e.target.checked || undefined })} />
        Suggestions on public form links (anonymous visitors; counts against your map quota)
      </label>
    </fieldset>
  )
}
