"use client"

import { AddressAutocomplete } from "@/components/address/address-autocomplete"
import type { PromptConfig } from "@/lib/apps/schema"

type Field = PromptConfig["fields"][number]

/**
 * A prompt's Address autocomplete (kind "address"): suggestions from the map
 * connector of the field SAVED on the page / app (read on the server; the
 * request names the app, page and field only). The value is the formatted
 * address; the picked address goes to `<name>_address` as JSON.
 */
export function AddressPromptInput({ id, field: f, value, set, setKey, picked, source }: {
  id: string
  field: Field
  value: string
  set: (v: string) => void
  setKey: (key: string, v: string) => void
  picked?: string
  source?: { app: string; page: string }
}) {
  let pickedValue: unknown = null
  try { pickedValue = picked ? JSON.parse(picked) : null } catch { pickedValue = null }
  return (
    <AddressAutocomplete
      id={id}
      label={f.label}
      value={value}
      target={source ? { kind: "session", body: { app: source.app, page: source.page, field_key: f.name } } : { kind: "none", reason: "Address suggestions appear in the running app" }}
      onChange={set}
      onPick={(address) => setKey(`${f.name}_address`, address ? JSON.stringify(address) : "")}
      picked={pickedValue}
      strict={f.address?.allow_manual === false}
      placeholder={f.placeholder ?? undefined}
      required={f.required}
      data-testid={`prompt-address-${f.name}`}
    />
  )
}
