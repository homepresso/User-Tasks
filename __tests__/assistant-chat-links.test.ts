/**
 * Agent reply links (security review 2026-11-29 finding 10): the app's own
 * links render as written; another host shows its full URL.
 */
import { describe, expect, it } from 'vitest'
import { chatLink } from '@/lib/assistants/chat-links'

describe('chatLink', () => {
  it('same-site paths and the app host are internal', () => {
    expect(chatLink('/tasks/1', 'app.usertasks.com')).toEqual({ href: '/tasks/1', external: false })
    expect(chatLink('https://app.usertasks.com/reports/2', 'app.usertasks.com')).toEqual({ href: 'https://app.usertasks.com/reports/2', external: false })
  })
  it('other hosts are external (shown as the full URL)', () => {
    expect(chatLink('https://evil.example/?d=185000', 'app.usertasks.com')).toEqual({ href: 'https://evil.example/?d=185000', external: true })
    expect(chatLink('https://app.usertasks.com.evil.example/x', 'app.usertasks.com')?.external).toBe(true)
  })
  it('refuses other schemes and protocol-relative paths', () => {
    expect(chatLink('javascript:alert(1)', 'h')).toBeNull()
    expect(chatLink('//evil.example/x', 'h')).toBeNull()
    expect(chatLink('/\\evil.example', 'h')).toBeNull()
  })
})
