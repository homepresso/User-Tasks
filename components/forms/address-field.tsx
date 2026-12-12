'use client'

import { AddressAutocomplete, type AddressTarget } from '@/components/address/address-autocomplete'
import { addressFillPatch, addressObjectKey, addressText, allowsManualAddress } from '@/lib/forms/address-field'
import type { TaskFieldDef } from '@/lib/task-field-schema'
import { useFormLookupSource, type FormLookupSource } from './lookup-field'

/**
 * A form's Address autocomplete field (TaskFieldDef type `address`): where
 * its requests go comes from the surrounding form (a task, a reusable form,
 * a public link, the designer preview) — the server reads the connector from
 * the saved field. Picking stores the address as `<key>_address` and fills
 * the fields the designer mapped (lib/forms/address-field.ts).
 */
export function addressTargetFor(source: FormLookupSource | null, field: Pick<TaskFieldDef, 'key' | 'address'>): AddressTarget {
  if (!field.address?.connector_id) return { kind: 'none', reason: source?.kind === 'preview' ? 'Choose a map connector in the field\'s settings to see suggestions' : undefined }
  if (!source) return { kind: 'none', reason: 'Address suggestions appear when the form is filled in' }
  if (source.kind === 'task') return { kind: 'session', body: { task_id: source.taskId, field_key: field.key } }
  if (source.kind === 'form') {
    if (source.anonymous) {
      return field.address?.public_lookup
        ? { kind: 'public', token: source.anonymous.token, uploadKey: source.anonymous.uploadKey, fieldKey: field.key }
        : { kind: 'none' }
    }
    return { kind: 'session', body: { form_id: source.formId, field_key: field.key } }
  }
  // Designer preview: the unsaved field's connector (needs designer rights and View on the connector).
  return field.address?.connector_id
    ? { kind: 'session', body: { connector_id: field.address.connector_id } }
    : { kind: 'none', reason: 'Choose a map connector in the field\'s settings to see suggestions' }
}

export function AddressField({ field, value, values, onChange, setValue, id, describedBy, invalid, disabled }: {
  field: TaskFieldDef
  value: unknown
  values: Record<string, unknown>
  onChange: (value: unknown) => void
  setValue: (key: string, value: unknown) => void
  id: string
  describedBy?: string
  invalid?: boolean
  disabled?: boolean
}) {
  const source = useFormLookupSource()
  const objectKey = addressObjectKey(field.key)
  return (
    <AddressAutocomplete
      id={id}
      label={field.label}
      value={addressText(value)}
      target={addressTargetFor(source, field)}
      onChange={(text) => onChange(text)}
      onPick={(address) => {
        setValue(objectKey, address)
        // Mapped fields follow a pick; editing the text by hand leaves them as they are.
        if (address) for (const [key, v] of Object.entries(addressFillPatch(field.address, address))) setValue(key, v)
      }}
      picked={values[objectKey]}
      strict={!allowsManualAddress(field.address)}
      placeholder={field.placeholder}
      required={field.required}
      invalid={invalid}
      describedBy={describedBy}
      disabled={disabled}
      data-testid={`address-field-${field.key}`}
    />
  )
}
