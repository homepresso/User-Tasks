/**
 * Out of office (F4) in the UI: the avatar menu has the Out of office item
 * (to the dedicated page), the away marker and a one-click turn off; the
 * page sits in Settings → Account for everyone; Home and My tasks have the
 * button and the "You're out of office" banner; the timeline names
 * 'delegated' events; the User Task step can turn delegation off.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ROUTE_RULES } from '@/lib/route-permissions'
import { PAGE_SHORTCUTS } from '@/lib/search/pages'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

describe('avatar menu', () => {
  const src = read('components/layout/user-menu.tsx')
  it('has an Out of office item that opens the out-of-office page', () => {
    expect(src).toContain('data-user-menu-out-of-office')
    expect(src).toMatch(/href="\/settings\/out-of-office"[^>]*data-user-menu-out-of-office/)
  })
  it('marks the avatar while away and offers a one-click turn off', () => {
    expect(src).toContain('data-out-of-office-marker')
    expect(src).toContain('data-user-menu-out-of-office-off')
    expect(src).toContain('useTurnOffOutOfOffice')
    expect(src).toMatch(/\(out of office\)/)
  })
})

describe('the out-of-office page', () => {
  it('exists under Settings and every member may open it', () => {
    expect(existsSync(join(process.cwd(), 'app/(dashboard)/settings/out-of-office/page.tsx'))).toBe(true)
    expect(read('components/settings/settings-frame.tsx')).toMatch(/\{ label: "Out of office", href: "\/settings\/out-of-office", icon: PlaneTakeoff, everyone: true \}/)
    const rule = ROUTE_RULES.find((r) => '/settings/out-of-office'.startsWith(r.prefix))
    expect(rule?.anyOf).toContain('tasks.view_own')
  })
  it('is findable in search', () => {
    expect(PAGE_SHORTCUTS.some((p) => p.href === '/settings/out-of-office')).toBe(true)
  })
  it('has the essentials, routing rules, delegated-to-me and manage-for', () => {
    const page = read('components/out-of-office/out-of-office-settings.tsx')
    const form = read('components/out-of-office/out-of-office-form.tsx')
    expect(form).toContain('data-out-of-office-toggle')
    expect(form).toMatch(/aria-label="Out of office from"/)
    expect(form).toMatch(/aria-label="Out of office until"/)
    expect(form).toMatch(/aria-label="Out of office message"/)
    expect(form).toContain('Send tasks to')
    expect(page).toContain('data-delegation-rule-add')
    expect(page).toContain('ConditionRow')
    expect(page).toContain('data-delegated-to-me')
    expect(page).toContain('data-out-of-office-manage-for')
  })
})

describe('Home and My tasks', () => {
  it('show the Out of office button next to Queue rules', () => {
    expect(read('components/home/home-tabs.tsx')).toMatch(/<QueueRulesButton \/>\s*<OutOfOfficeButton \/>/)
    expect(read('app/(dashboard)/tasks/page.tsx')).toMatch(/<QueueRulesButton \/>\s*<OutOfOfficeButton \/>/)
  })
  it('show the out-of-office banner with Turn off', () => {
    expect(read('components/home/home-dashboard.tsx')).toContain('<OutOfOfficeBanner />')
    expect(read('app/(dashboard)/tasks/page.tsx')).toContain('<OutOfOfficeBanner />')
    expect(read('components/out-of-office/out-of-office-button.tsx')).toContain('data-out-of-office-banner-off')
  })
})

describe('task history and the User Task step', () => {
  it('names delegated events', () => {
    expect(read('components/tasks/timeline.tsx')).toMatch(/delegated: 'delegated this task'/)
  })
  it('lets a step turn delegation off (allow_delegate)', () => {
    expect(read('components/automations/user-task-config.tsx')).toContain('data-allow-delegate')
    expect(read('lib/workflow-engine.ts')).toMatch(/allow_delegate: allowDelegate/)
  })
})
