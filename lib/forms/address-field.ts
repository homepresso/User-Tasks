/**
 * Address autocomplete field (TaskFieldDef type `address`): its settings and
 * stored values (pure, isomorphic).
 *
 * Value: `<key>` = the formatted address (text — a manual entry when
 * allowed); `<key>_address` = the normalized address the person picked
 * ({ formatted, line1, line2, city, region, postcode, country, country_code,
 * lat, lng, place_id, provider }) or null — so workflows read
 * {{task_data.<key>}} and {{task_data.<key>_address.city}}. With output
 * "structured" `<key>` itself is the object ({{<key>.city}},
 * {{<key>.formatted}}). `fill` copies parts into other fields of the form on
 * selection (line1 → street, city → city …).
 *
 * Suggestions come from the field's own map connector, resolved on the
 * server from the saved form (lib/services/address-lookup.ts) — the browser
 * never names a connector and never sees its key.
 */

import { isPlainObject } from '@/lib/utils/guards'
import {
  ADDRESS_PARTS, addressObjectKey, addressPartValue, normalizeAddressValue, parseCountryList,
  type AddressPart, type NormalizedAddress,
} from '@/lib/address/types'

export interface AddressFieldConfig {
  /** The map connector (tenant_connectors.id: Google Maps Platform / Azure Maps) suggestions come from. */
  connector_id?: string
  /** Only addresses in these countries (ISO 3166 alpha-2); empty: the connector's setting. */
  countries?: string[]
  /** Typing an address that is not a suggestion is allowed (default true; stored only when false). */
  allow_manual?: boolean
  /** What `<key>` holds: the formatted text (default) or the address object. */
  output?: 'formatted' | 'structured'
  /** Copy parts of the picked address into other fields: part → field key. */
  fill?: Partial<Record<AddressPart, string>>
  /** Suggestions on public form links (anonymous visitors; default off). */
  public_lookup?: boolean
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEY_RE = /^[a-z0-9][a-z0-9_]{0,63}$/

export { addressObjectKey }

export function normalizeAddressConfig(raw: unknown): AddressFieldConfig {
  const out: AddressFieldConfig = {}
  if (!isPlainObject(raw)) return out
  if (typeof raw.connector_id === 'string' && UUID_RE.test(raw.connector_id.trim())) out.connector_id = raw.connector_id.trim().toLowerCase()
  const countries = parseCountryList(raw.countries)
  if (countries.length) out.countries = countries
  if (raw.allow_manual === false) out.allow_manual = false
  if (raw.output === 'structured') out.output = 'structured'
  if (raw.public_lookup === true) out.public_lookup = true
  if (isPlainObject(raw.fill)) {
    const fill: Partial<Record<AddressPart, string>> = {}
    for (const part of ADDRESS_PARTS) {
      const target = raw.fill[part]
      if (typeof target === 'string' && KEY_RE.test(target.trim())) fill[part] = target.trim()
    }
    if (Object.keys(fill).length) out.fill = fill
  }
  return out
}

export function allowsManualAddress(config: AddressFieldConfig | undefined): boolean {
  return config?.allow_manual !== false
}

/**
 * A designer problem with the settings: a fill target that is not another
 * field of the form. No connector is not a problem (the field is then a
 * plain text input; the designer's properties ask for one).
 */
export function addressConfigProblem(config: AddressFieldConfig | undefined, key: string, otherKeys: readonly string[]): string | null {
  for (const [part, target] of Object.entries(config?.fill ?? {})) {
    if (target === key || target === addressObjectKey(key)) return `“Fill ${part}” can't write to this field itself`
    if (!otherKeys.includes(target)) return `“Fill ${part}”: there is no field “${target}” on this form`
  }
  return null
}

/** The other fields' values a picked address fills (null clears them when the address is cleared). */
export function addressFillPatch(config: AddressFieldConfig | undefined, address: NormalizedAddress | null): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const [part, target] of Object.entries(config?.fill ?? {}) as Array<[AddressPart, string]>) {
    patch[target] = address ? addressPartValue(address, part) : null
  }
  return patch
}

/** The formatted text of an address field's value (text, or the object of a structured field). */
export function addressText(value: unknown): string {
  if (typeof value === 'string') return value
  return normalizeAddressValue(value)?.formatted ?? ''
}

/**
 * What a submission stores for an address field: the text, the picked
 * address (kept only when its formatted text is still the value — an edit
 * after picking makes it a manual entry) and the error when a manual entry
 * isn't allowed.
 */
export function storedAddressValues(
  key: string,
  config: AddressFieldConfig | undefined,
  value: unknown,
  sentAddress: unknown,
): { values: Record<string, unknown>; error: string | null } {
  const text = addressText(value).trim().slice(0, 2000)
  const picked = normalizeAddressValue(sentAddress) ?? (isPlainObject(value) ? normalizeAddressValue(value) : null)
  const address = text && picked && picked.formatted.trim() === text ? picked : null
  const error = text && !address && !allowsManualAddress(config) ? 'choose an address from the suggestions' : null
  const main = !text ? null : config?.output === 'structured' && address ? address : text
  return { values: { [key]: main, [addressObjectKey(key)]: address }, error }
}
