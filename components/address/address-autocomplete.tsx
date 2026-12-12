'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { Loader2, MapPin } from 'lucide-react'
import { FloatingLayer } from '@/components/ui/floating-layer'
import { ADDRESS_LIMITS, normalizeAddressValue, type AddressSuggestion, type NormalizedAddress } from '@/lib/address/types'
import { cn } from '@/lib/utils'

/**
 * Address autocomplete: an ARIA 1.2 combobox (input + listbox). Typing asks
 * the server for suggestions (debounced, the previous request aborted, one
 * session token per pick so autocomplete + details bill as one session);
 * ↑/↓ move, Enter picks, Esc closes. Picking fetches the normalized address
 * and fills the text with its formatted form.
 *
 * Graceful degradation: when the provider (or the connector) fails, the
 * control says so once and stays a plain text input — the typed text is the
 * value. Keys never reach the browser: requests name where the control is
 * (`target`), the server reads the connector from the saved field.
 */

/** Where the control's requests go: a signed-in surface (body names task / form / app page / preview) or a public form link. */
export type AddressTarget =
  | { kind: 'session'; body: Record<string, unknown> }
  | { kind: 'public'; token: string; uploadKey?: string; fieldKey: string }
  | { kind: 'none'; reason?: string }

type Provider = 'google' | 'azure'

/**
 * What a failed suggestion request does to the control: a rate limit is
 * temporary (say so, keep suggesting); anything else (the connector is off
 * or missing, the provider is down, a revoked key, no access) turns the
 * control into a plain text input for the rest of the visit.
 */
export function addressFailureMode(status: number | undefined): 'retry' | 'degrade' {
  return status === 429 ? 'retry' : 'degrade'
}

function newSessionToken(): string {
  const c = (globalThis as { crypto?: Crypto }).crypto
  if (c?.randomUUID) return c.randomUUID()
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 14)}`.slice(0, 36)
}

async function post(target: AddressTarget, op: 'autocomplete' | 'details', payload: Record<string, unknown>, signal?: AbortSignal): Promise<any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  if (target.kind === 'none') throw new Error(target.reason ?? 'Suggestions are not available here')
  const url = target.kind === 'public' ? `/api/public/forms/${encodeURIComponent(target.token)}/address` : `/api/address/${op}`
  const body = target.kind === 'public' ? { op, field_key: target.fieldKey, ...payload } : { ...target.body, ...payload }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (target.kind === 'public' && target.uploadKey) headers['x-upload-key'] = target.uploadKey
  const res = await fetch(url, { method: 'POST', headers, credentials: 'same-origin', body: JSON.stringify(body), signal })
  const json = await res.json().catch(() => null)
  if (!res.ok) {
    const err = new Error(res.status === 429 ? 'Too many address searches — wait a moment' : json?.error ?? 'Address suggestions are not available right now') as Error & { status?: number }
    err.status = res.status
    throw err
  }
  return json
}

export interface AddressAutocompleteProps {
  id: string
  label: string
  value: string
  target: AddressTarget
  /** The typed / picked text. */
  onChange: (text: string) => void
  /** The picked address (null when the text was edited by hand or cleared). */
  onPick: (address: NormalizedAddress | null) => void
  /** Narrow suggestions to one country (must be within the field's list). */
  country?: string | null
  placeholder?: string
  disabled?: boolean
  required?: boolean
  invalid?: boolean
  describedBy?: string
  className?: string
  /** Manual entry not allowed: says so when the text isn't a pick. */
  strict?: boolean
  /** The current picked address (to show "picked" state). */
  picked?: unknown
  /** The input lost focus (an Input widget commits a typed address then). */
  onBlur?: () => void
  'data-testid'?: string
}

export function AddressAutocomplete({ id, label, value, target, onChange, onPick, country, placeholder, disabled, required, invalid, describedBy, className, strict, picked, onBlur, ...rest }: AddressAutocompleteProps) {
  const listId = useId()
  const statusId = useId()
  const boxRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<AddressSuggestion[]>([])
  const [active, setActive] = useState(-1)
  const [state, setState] = useState<'idle' | 'loading' | 'done' | 'error'>('idle')
  const [status, setStatus] = useState('')
  const [provider, setProvider] = useState<Provider | null>(null)
  /** The provider failed: the control is a plain text input from now on. */
  const [degraded, setDegraded] = useState(target.kind === 'none')
  const session = useRef<string | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const abort = useRef<AbortController | null>(null)

  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); abort.current?.abort() }, [])

  const close = () => { setOpen(false); setActive(-1) }

  const search = (text: string) => {
    if (timer.current) clearTimeout(timer.current)
    abort.current?.abort()
    const q = text.trim()
    if (degraded || q.length < ADDRESS_LIMITS.minQuery) { setItems([]); setState('idle'); close(); return }
    timer.current = setTimeout(async () => {
      const ctrl = new AbortController()
      abort.current = ctrl
      session.current ??= newSessionToken()
      setState('loading')
      setStatus('Searching…')
      try {
        const json = await post(target, 'autocomplete', { query: q.slice(0, ADDRESS_LIMITS.maxQuery), session_token: session.current, ...(country ? { country } : {}) }, ctrl.signal)
        if (ctrl.signal.aborted) return
        const list: AddressSuggestion[] = Array.isArray(json?.suggestions) ? json.suggestions : []
        setProvider(json?.provider === 'google' || json?.provider === 'azure' ? json.provider : null)
        setItems(list)
        setActive(list.length ? 0 : -1)
        setState('done')
        setStatus(list.length ? `${list.length} suggestion${list.length === 1 ? '' : 's'}` : 'No matching addresses')
        setOpen(true)
      } catch (e) {
        if ((e as Error).name === 'AbortError') return
        const status = (e as { status?: number }).status
        setItems([])
        setState('error')
        setOpen(false)
        if (addressFailureMode(status) === 'retry') { setStatus((e as Error).message); return }
        // Any other failure: plain text from here on.
        setDegraded(true)
        setStatus('Address suggestions are unavailable — type the full address')
      }
    }, ADDRESS_LIMITS.debounceMs)
  }

  const onInput = (text: string) => {
    onChange(text)
    onPick(null)
    search(text)
  }

  const choose = async (s: AddressSuggestion) => {
    close()
    const fallback = s.secondary ? `${s.primary}, ${s.secondary}` : s.primary
    onChange(fallback)
    setState('loading')
    setStatus('Getting the address…')
    try {
      const json = await post(target, 'details', { id: s.id, session_token: session.current, ...(country ? { country } : {}) })
      const address = normalizeAddressValue(json?.address)
      if (!address) throw new Error('No address')
      onChange(address.formatted)
      onPick(address)
      setState('done')
      setStatus(`Picked ${address.formatted}`)
    } catch {
      // The suggestion text stays (a manual entry); the control keeps working.
      onPick(null)
      setState('error')
      setStatus('Could not get the full address — check the text')
    } finally {
      session.current = null
    }
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!open && items.length) { setOpen(true); setActive(0); return }
      setActive((i) => (items.length ? (i + 1) % items.length : -1))
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      setActive((i) => (items.length ? (i <= 0 ? items.length - 1 : i - 1) : -1))
    } else if (e.key === 'Enter') {
      if (open && active >= 0 && items[active]) { e.preventDefault(); void choose(items[active]) }
    } else if (e.key === 'Escape') {
      if (open) { e.preventDefault(); e.stopPropagation(); close() }
    }
  }

  const activeId = open && active >= 0 ? `${listId}-opt-${active}` : undefined
  const isPicked = Boolean(normalizeAddressValue(picked))
  const hint = degraded
    ? (target.kind === 'none' ? target.reason ?? null : status)
    : strict && value.trim() && !isPicked && state !== 'loading' ? 'Choose an address from the suggestions' : null

  return (
    <div className={cn('relative', className)} data-address-field data-testid={rest['data-testid']}>
      <div ref={boxRef} className={cn('flex h-10 items-center gap-2 rounded-md border bg-surface px-3', invalid ? 'border-(--status-blocked)' : 'border-border', disabled && 'opacity-60')}>
        <MapPin size={14} className="shrink-0 text-fg-muted" aria-hidden />
        <input
          id={id}
          type="text"
          role={degraded ? undefined : 'combobox'}
          aria-expanded={degraded ? undefined : open}
          aria-controls={degraded ? undefined : listId}
          aria-autocomplete={degraded ? undefined : 'list'}
          aria-activedescendant={activeId}
          aria-describedby={[describedBy, statusId].filter(Boolean).join(' ') || undefined}
          aria-invalid={invalid || undefined}
          aria-required={required || undefined}
          autoComplete={degraded ? 'street-address' : 'off'}
          disabled={disabled}
          className="h-full w-full min-w-0 flex-1 bg-transparent text-sm text-fg outline-none"
          value={value}
          placeholder={placeholder || (degraded ? 'Type the full address' : 'Start typing an address…')}
          maxLength={2000}
          onChange={(e) => onInput(e.target.value)}
          onKeyDown={onKeyDown}
          onBlur={onBlur}
          onFocus={() => { if (items.length && !degraded) setOpen(true) }}
          data-address-input
        />
        {state === 'loading' && <Loader2 size={14} className="shrink-0 animate-spin text-fg-muted" aria-hidden />}
      </div>
      <p id={statusId} className="sr-only" aria-live="polite">{status}</p>
      {hint && <p className="mt-1 text-2xs text-fg-muted" data-address-hint>{hint}</p>}
      {!degraded && (
        <FloatingLayer anchorRef={boxRef} open={open} onDismiss={close} className="overflow-y-auto rounded-lg border py-1 shadow-lg bg-panel border-border text-fg" data-testid="address-suggestions">
          <ul id={listId} role="listbox" aria-label={`${label} suggestions`}>
            {items.map((s, i) => (
              <li
                key={s.id}
                id={`${listId}-opt-${i}`}
                role="option"
                aria-selected={i === active}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => void choose(s)}
                className={cn('cursor-pointer px-3 py-2 text-sm', i === active ? 'bg-primary-wash' : '')}
                data-address-option
              >
                <span className="block truncate font-medium">{s.primary}</span>
                {s.secondary && <span className="block truncate text-xs text-fg-muted">{s.secondary}</span>}
              </li>
            ))}
          </ul>
          {state === 'done' && !items.length && <p className="px-3 py-2 text-xs text-fg-muted">No matching addresses — keep typing{strict ? '' : ', or use the text as it is'}</p>}
          {/* Google's terms: predictions shown without a Google map carry the Google attribution. */}
          {provider === 'google' && <p className="border-t border-border px-3 pt-1.5 pb-0.5 text-right text-2xs text-fg-muted" data-address-attribution>powered by <span className="font-medium">Google</span></p>}
          {provider === 'azure' && <p className="border-t border-border px-3 pt-1.5 pb-0.5 text-right text-2xs text-fg-muted" data-address-attribution>© Microsoft Azure Maps</p>}
        </FloatingLayer>
      )}
    </div>
  )
}
