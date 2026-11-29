/**
 * The workflow designer's config panel layout (components/automations/config-section.tsx,
 * lib/config-sections.ts): section open / closed state and its storage,
 * the collapsed summary, and the accessibility wiring of sections, fields
 * and info tips.
 */
import { describe, expect, it } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  CONFIG_SECTIONS_STORAGE_KEY, isSectionOpen, joinSummary, loadSectionMap, saveSectionMap, sectionKey, toggleSection,
} from '@/lib/config-sections'
import { ConfigField, ConfigSection, InfoTip } from '@/components/automations/config-section'

/* eslint-disable @typescript-eslint/no-explicit-any -- markup fixtures */

/** createElement with children passed positionally (the components' children prop is required). */
const h = createElement as (type: any, props?: any, ...children: any[]) => any

function memoryStorage(initial: Record<string, string> = {}) {
  const data = { ...initial }
  return { data, getItem: (k: string) => data[k] ?? null, setItem: (k: string, v: string) => { data[k] = v } }
}

describe('section state', () => {
  it('keys sections by node type, so the same section id is remembered per step type', () => {
    expect(sectionKey('user_task', 'advanced')).toBe('user_task.advanced')
    expect(sectionKey('http_request', 'advanced')).not.toBe(sectionKey('user_task', 'advanced'))
    expect(sectionKey(undefined, 'step')).toBe('step')
  })

  it('uses the default until the person chooses, then their choice', () => {
    expect(isSectionOpen({}, 'user_task.task', true)).toBe(true)
    expect(isSectionOpen({}, 'user_task.advanced', false)).toBe(false)
    expect(isSectionOpen({ 'user_task.advanced': true }, 'user_task.advanced', false)).toBe(true)
    expect(isSectionOpen({ 'user_task.task': false }, 'user_task.task', true)).toBe(false)
  })

  it('toggles, storing only choices that differ from the default', () => {
    const opened = toggleSection({}, 'user_task.advanced', false)
    expect(opened).toEqual({ 'user_task.advanced': true })
    const closedAgain = toggleSection(opened, 'user_task.advanced', false)
    expect(closedAgain).toEqual({})
    expect(toggleSection({}, 'user_task.task', true)).toEqual({ 'user_task.task': false })
  })

  it('round-trips through storage and ignores junk', () => {
    const storage = memoryStorage()
    expect(saveSectionMap(storage, { 'user_task.advanced': true, 'send_email.delivery': false })).toBe(true)
    expect(JSON.parse(storage.data[CONFIG_SECTIONS_STORAGE_KEY])).toEqual({ 'user_task.advanced': true, 'send_email.delivery': false })
    expect(loadSectionMap(storage)).toEqual({ 'user_task.advanced': true, 'send_email.delivery': false })
    expect(loadSectionMap(memoryStorage({ [CONFIG_SECTIONS_STORAGE_KEY]: 'not json' }))).toEqual({})
    expect(loadSectionMap(memoryStorage({ [CONFIG_SECTIONS_STORAGE_KEY]: '[1,2]' }))).toEqual({})
    expect(loadSectionMap(memoryStorage({ [CONFIG_SECTIONS_STORAGE_KEY]: '{"a":true,"b":"yes","c":false}' }))).toEqual({ a: true, c: false })
    expect(loadSectionMap(null)).toEqual({})
    expect(saveSectionMap(null, {})).toBe(false)
    const throwing = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } }
    expect(loadSectionMap(throwing)).toEqual({})
    expect(saveSectionMap(throwing, {})).toBe(false)
  })

  it('joins summary parts, skipping empty ones', () => {
    expect(joinSummary('Assigned to {{manager_id}}', '', null, undefined, false, 'one person claims it')).toBe('Assigned to {{manager_id}} · one person claims it')
    expect(joinSummary()).toBe('')
  })
})

const html = (el: any) => renderToStaticMarkup(el)

describe('ConfigSection', () => {
  it('renders an open section: a heading whose button controls the body, no summary', () => {
    const out = html(h(ConfigSection, { id: 'task', scope: 'user_task', title: 'Task', summary: 'Review invoice · High priority' }, h('p', null, 'body')))
    expect(out).toMatch(/<section aria-labelledby="([^"]+)"[^>]*data-config-section="task"[^>]*data-open="true"/)
    const titleId = out.match(/<section aria-labelledby="([^"]+)"/)![1]
    expect(out).toContain(`id="${titleId}"`)
    expect(out).toMatch(/<h4[^>]*><button type="button" aria-expanded="true" aria-controls="([^"]+)"/)
    const bodyId = out.match(/aria-controls="([^"]+)"/)![1]
    expect(out).toMatch(new RegExp(`<div id="${bodyId}"[^>]*data-config-section-body`))
    expect(out).not.toMatch(new RegExp(`<div id="${bodyId}" hidden`))
    expect(out).not.toContain('data-config-section-summary')
    expect(out).toContain('<p>body</p>')
  })

  it('renders a closed section with its summary, describing the button, and keeps the fields mounted but hidden', () => {
    const out = html(h(ConfigSection, { id: 'advanced', scope: 'user_task', title: 'Advanced', defaultOpen: false, summary: 'No redirect' }, h('input', { defaultValue: 'kept' })))
    expect(out).toContain('data-open="false"')
    expect(out).toContain('aria-expanded="false"')
    const summaryId = out.match(/aria-describedby="([^"]+)"/)![1]
    expect(out).toMatch(new RegExp(`id="${summaryId}"[^>]*data-config-section-summary="">No redirect<`))
    expect(out).toMatch(/<div id="[^"]+" hidden=""[^>]*data-config-section-body/)
    expect(out).toContain('value="kept"')
  })

  it('a fixed section has a plain heading, always open', () => {
    const out = html(h(ConfigSection, { id: 'settings', title: 'Settings', collapsible: false, defaultOpen: false, summary: 'ignored' }, h('p', null, 'x')))
    expect(out).not.toContain('<button')
    expect(out).toContain('data-open="true"')
    expect(out).not.toContain('hidden=""')
    expect(out).not.toContain('ignored')
  })

  it('draws a divider except for the first section, and the title in the section title style', () => {
    expect(html(h(ConfigSection, { id: 'a', title: 'A' }, null))).toContain('border-t')
    expect(html(h(ConfigSection, { id: 'a', title: 'A', first: true }, null))).not.toContain('border-t')
    expect(html(h(ConfigSection, { id: 'a', title: 'A' }, null))).toMatch(/uppercase[^"]*font-semibold|font-semibold[^"]*uppercase/)
  })
})

describe('ConfigField', () => {
  it('ties the label to a native control and the hint to aria-describedby', () => {
    const out = html(h(ConfigField, { label: 'Priority', hint: 'Shown on the task' }, h('select', null, h('option', null, 'High'))))
    const controlId = out.match(/<label id="[^"]+" for="([^"]+)"/)![1]
    expect(out).toMatch(new RegExp(`<select id="${controlId}" aria-describedby="([^"]+)"`))
    const hintId = out.match(/aria-describedby="([^"]+)"/)![1]
    expect(out).toContain(`<p id="${hintId}"`)
    expect(out).toContain('Shown on the task')
  })

  it('names a group of controls with the label', () => {
    const out = html(h(ConfigField, { label: 'Due date', bind: 'group' }, h('button', { type: 'button' }, 'Relative'), h('input', null)))
    const labelId = out.match(/<span id="([^"]+)" class="text-xs font-medium text-fg">Due date/)![1]
    expect(out).toContain(`role="group" aria-labelledby="${labelId}"`)
  })

  it('passes the label as ariaLabel for expression inputs', () => {
    function Fake(props: { ariaLabel?: string }) { return h('div', { 'aria-label': props.ariaLabel }) }
    expect(html(h(ConfigField, { label: 'Task title', bind: 'aria' }, h(Fake)))).toContain('aria-label="Task title"')
  })

  it('moves long help into an info button', () => {
    const out = html(h(ConfigField, { label: 'Queue behaviour', info: 'Queued tasks wait for the assignee to accept.' }, h('select', null)))
    expect(out).toMatch(/<button type="button"[^>]*aria-expanded="false"[^>]*aria-haspopup="dialog"[^>]*aria-label="About Queue behaviour"/)
    // The long text is in the popover (rendered on open), not under the field.
    expect(out).not.toContain('Queued tasks wait')
  })
})

describe('InfoTip', () => {
  it('is a labelled button that opens a dialog', () => {
    const out = html(h(InfoTip, { label: 'About outcomes', learnMoreHref: '/docs/tasks' }, 'text'))
    expect(out).toContain('aria-label="About outcomes"')
    expect(out).toContain('aria-haspopup="dialog"')
  })
})
