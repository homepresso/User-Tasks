'use client'

import { useEffect, useState } from 'react'
import { useSubmitGuard } from '@/hooks/use-submit-guard'
import { CheckCircle2, Loader2, Send } from 'lucide-react'

const initialForm = { name: '', email: '', company: '', comments: '', website: '' }

/** The `subject` query parameter as plain text (one line, at most 120 characters), or null. */
export function subjectFromSearch(search: string): string | null {
  const raw = new URLSearchParams(search).get('subject')
  const text = raw?.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120)
  return text || null
}

export function ContactForm() {
  const [form, setForm] = useState(initialForm)
  const [status, setStatus] = useState<'idle' | 'sending' | 'sent'>('idle')
  // Synchronous guard: a double click / Enter in one frame would send the message twice.
  const sendGuard = useSubmitGuard()
  const [error, setError] = useState<string | null>(null)
  // /contact?subject=… (e.g. "Infrastructure add-on: early access" from an extension page) starts the message with it.
  useEffect(() => {
    const subject = subjectFromSearch(window.location.search)
    if (subject) setForm((current) => (current.comments ? current : { ...current, comments: `${subject}\n\n` }))
  }, [])
  const set = (key: keyof typeof form) => (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm((current) => ({ ...current, [key]: event.target.value }))

  async function submit(event: React.FormEvent) {
    event.preventDefault()
    await sendGuard.run(async () => {
      setError(null)
      setStatus('sending')
      try {
        const response = await fetch('/api/contact', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(form) })
        const result = await response.json().catch(() => ({}))
        if (!response.ok) throw new Error(result.error || 'Unable to send your message.')
        setForm(initialForm)
        setStatus('sent')
      } catch (submitError) {
        setError(submitError instanceof Error ? submitError.message : 'Unable to send your message.')
        setStatus('idle')
      }
    })
  }

  if (status === 'sent') return <div className="s-stack justify-items-center py-6 text-center" role="status"><CheckCircle2 className="text-(color:--site-accent-ink)" size={32} aria-hidden="true" /><h2 className="s-heading" data-size="h4">Thanks, we received your message.</h2><p className="s-small">The UserTasks team will review your enquiry and follow up using the email you provided.</p><button type="button" onClick={() => setStatus('idle')} className="s-link cursor-pointer border-0 bg-transparent p-0 text-sm">Send another message</button></div>

  return <form onSubmit={submit} className="s-form" aria-busy={status === 'sending'}>
    <input name="website" value={form.website} onChange={set('website')} tabIndex={-1} autoComplete="off" aria-hidden="true" className="s-sr-only" />
    <div className="s-form-row">
      <label className="s-field"><span className="s-label">Name</span><input required minLength={2} maxLength={120} autoComplete="name" value={form.name} onChange={set('name')} className="s-input" placeholder="Your name" /></label>
      <label className="s-field"><span className="s-label">Work email</span><input required type="email" maxLength={254} autoComplete="email" value={form.email} onChange={set('email')} className="s-input" placeholder="you@company.com" /></label>
    </div>
    <label className="s-field"><span className="s-label">Company</span><input required minLength={2} maxLength={160} autoComplete="organization" value={form.company} onChange={set('company')} className="s-input" placeholder="Company name" /></label>
    <label className="s-field"><span className="s-label">How can we help?</span><textarea required minLength={10} maxLength={5000} rows={7} value={form.comments} onChange={set('comments')} className="s-input" placeholder="Tell us about your workflow, migration, on-premises deployment, or automation requirements." /></label>
    {error ? <p role="alert" className="s-form-error">{error}</p> : null}
    <button type="submit" disabled={status === 'sending'} className="s-button" data-variant="primary" data-size="lg">{status === 'sending' ? <Loader2 className="animate-spin" size={17} aria-hidden="true" /> : <Send size={17} aria-hidden="true" />}{status === 'sending' ? 'Sending…' : 'Send message'}</button>
    <p className="s-form-footnote text-center">We use these details only to respond to your enquiry.</p>
  </form>
}
