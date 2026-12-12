"use client"

import { Input } from "@/components/ui/input"
import { Eye, EyeOff } from "lucide-react"
import { useId, useState } from "react"
import type { ConnectorField } from "@/lib/connectors/registry"
import { credentialFieldState, getConnectorFieldValidationError, getVisibleConnectorFields, isConnectorFieldRequired } from "@/lib/connectors/form-state"
import { MASKED_SECRET } from "@/lib/secret-format"

interface FieldRendererProps {
  fields: ConnectorField[]
  values: Record<string, any>
  onChange: (key: string, value: any) => void
  /**
   * Edit screen of a saved connector: stored secrets (masked by the server)
   * show as "Set · Replace" and blank optional secrets as "Not set", each its
   * own control, so one credential (e.g. a webhook secret) can be set or
   * replaced without re-entering the others.
   */
  editing?: boolean
}

export function ConnectorFieldRenderer({ fields, values, onChange, editing = false }: FieldRendererProps) {
  const visibleFields = getVisibleConnectorFields(fields, values)

  return (
    // Two columns in the wide setup and detail dialogs; one on narrow screens.
    <div className="grid items-start gap-3 md:grid-cols-2">
      {visibleFields.map(field => (
        <FieldInput
          key={field.key}
          field={field}
          values={values}
          required={isConnectorFieldRequired(field, values)}
          value={values[field.key] ?? field.defaultValue ?? ''}
          onChange={v => onChange(field.key, v)}
          editing={editing}
        />
      ))}
    </div>
  )
}

const isSecretField = (field: ConnectorField) => field.type === 'password' || field.type === 'textarea'

function FieldInput({ field, values, required, value, onChange, editing }: { field: ConnectorField; values: Record<string, any>; required: boolean; value: any; onChange: (v: any) => void; editing: boolean }) {
  const [showPassword, setShowPassword] = useState(false)
  // Replacing a stored secret: the field shows an empty input with "Keep current".
  const [replacing, setReplacing] = useState(false)
  const state = credentialFieldState(value)
  const stored = editing && state === 'stored'
  const secretStatus = editing && isSecretField(field)
    ? (stored ? 'Set' : replacing ? 'Replacing' : state === 'empty' ? 'Not set' : null)
    : null
  const error = getConnectorFieldValidationError(field, values)
  const hasError = Boolean(error)
  // Label, help and error wired to the control (they were visual only).
  const id = `connector-field-${useId()}`
  const describedBy = [field.helpText && `${id}-help`, field.setupHint && `${id}-hint`, error && `${id}-err`].filter(Boolean).join(' ') || undefined
  const a11y = { id, 'aria-describedby': describedBy, 'aria-invalid': hasError || undefined, 'aria-required': required || undefined }

  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-xs font-medium text-fg">
        {field.label}
        {required && <span className="text-danger ml-0.5" aria-hidden="true">*</span>}
        {secretStatus && (
          <span
            data-testid={`credential-status-${field.key}`}
            className={`ml-2 rounded-full px-1.5 py-px text-2xs font-medium ${secretStatus === 'Set' ? 'bg-success/10 text-success' : 'bg-bg text-fg-muted border border-border'}`}
          >
            {secretStatus}
          </span>
        )}
      </label>

      {stored ? (
        <div className="flex items-center gap-2">
          <span
            {...a11y}
            role="textbox"
            aria-readonly="true"
            aria-label={`${field.label} (stored)`}
            className="flex h-9 flex-1 items-center rounded-lg border px-3 text-sm tracking-widest border-border text-fg-muted"
          >
            ••••••••
          </span>
          <button
            type="button"
            data-testid={`credential-replace-${field.key}`}
            className="shrink-0 text-xs font-medium underline underline-offset-2 text-primary-text"
            onClick={() => { setReplacing(true); onChange('') }}
          >
            Replace
          </button>
        </div>
      ) : field.type === 'select' ? (
        <select
          {...a11y}
          value={value}
          onChange={e => onChange(e.target.value)}
          className="w-full rounded-lg border px-3 py-2 text-sm"
          style={{ backgroundColor: 'var(--theme-card-bg)', borderColor: hasError ? 'var(--theme-danger)' : 'var(--theme-surface-border)', color: 'var(--theme-card-text)' }}
        >
          <option value="">Select…</option>
          {field.options?.map(opt => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      ) : field.type === 'textarea' ? (
        <textarea
          {...a11y}
          value={value}
          onChange={e => onChange(e.target.value)}
          placeholder={field.placeholder}
          rows={5}
          spellCheck={false}
          className="w-full rounded-lg border px-3 py-2 text-sm font-mono"
          style={{ backgroundColor: 'var(--theme-card-bg)', borderColor: hasError ? 'var(--theme-danger)' : 'var(--theme-surface-border)', color: 'var(--theme-card-text)' }}
        />
      ) : field.type === 'password' ? (
        <div className="relative">
          <Input
            {...a11y}
            type={showPassword ? 'text' : 'password'}
            value={value}
            onChange={e => onChange(e.target.value)}
            placeholder={field.placeholder}
            className="!pr-9 font-mono !text-sm"
            style={hasError ? { borderColor: 'var(--theme-danger)' } : undefined}
          />
          <button
            type="button"
            onClick={() => setShowPassword(!showPassword)}
            aria-label={showPassword ? `Hide ${field.label}` : `Show ${field.label}`}
            aria-pressed={showPassword}
            className="absolute right-2.5 top-1/2 -translate-y-1/2 hover:opacity-70 text-fg-muted"
          >
            {showPassword ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
          </button>
        </div>
      ) : (
        <Input
          {...a11y}
          type={field.type === 'number' ? 'number' : 'text'}
          value={value}
          onChange={e => {
            if (field.type === 'number') {
              onChange(e.target.value === '' ? '' : Number(e.target.value))
              return
            }
            onChange(e.target.value)
          }}
          placeholder={field.placeholder}
          className="!text-sm"
          style={hasError ? { borderColor: 'var(--theme-danger)' } : undefined}
        />
      )}

      {editing && replacing && !stored && (
        <button
          type="button"
          className="text-2xs font-medium underline underline-offset-2 text-fg-muted"
          onClick={() => { setReplacing(false); onChange(MASKED_SECRET) }}
        >
          Keep current value
        </button>
      )}

      {field.helpText && (
        <p id={`${id}-help`} className="text-2xs text-fg-muted">
          {field.helpText}
        </p>
      )}
      {field.setupHint && (
        <p id={`${id}-hint`} className="text-2xs text-fg">
          {field.setupHint}
        </p>
      )}
      {field.exampleText && (
        <p className="text-2xs font-mono text-fg-muted">
          Example: {field.exampleText}
        </p>
      )}
      {error && (
        <p id={`${id}-err`} role="alert" className="text-2xs text-danger">
          {error}
        </p>
      )}
    </div>
  )
}
