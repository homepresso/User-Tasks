'use client'

import { useEffect } from 'react'

const FOCUSABLE = 'a[href], button:not([disabled]), summary'
const CLOSE_DELAY = 160

/**
 * The behaviour for SiteNav's server-rendered markup (renders nothing):
 *
 * - Mega menus open on mouse hover (closing after a short delay, so the
 *   pointer can cross into the panel), on click, and on Enter, Space or
 *   ArrowDown (which also moves focus to the first link). Arrow keys move
 *   between links, Tab wraps inside the open panel, Escape closes and puts
 *   focus back on the trigger, and a click outside or a followed link closes.
 * - The phone menu button opens the sheet, focuses its first control, locks
 *   page scroll, and closes on Escape (focus back on the button) or on a link.
 * - The bar turns to frosted glass once the page scrolls.
 *
 * It marks the header `data-ready`, which switches off the CSS-only fallback.
 */
export function NavController() {
  useEffect(() => {
    const header = document.querySelector<HTMLElement>('[data-s-nav]')
    if (!header) return
    const triggers = Array.from(header.querySelectorAll<HTMLButtonElement>('[data-s-trigger]'))
    const panelOf = (trigger: HTMLButtonElement) => document.getElementById(trigger.getAttribute('aria-controls') ?? '')
    const toggle = header.querySelector<HTMLButtonElement>('[data-s-toggle]')
    const sheet = document.getElementById('s-mobile-menu')
    let current: HTMLButtonElement | null = null
    let timer: number | undefined

    const focusables = (root: HTMLElement) => Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0)
    const cancel = () => window.clearTimeout(timer)
    const close = (focusTrigger = false) => {
      cancel()
      if (!current) return
      const trigger = current
      trigger.setAttribute('aria-expanded', 'false')
      panelOf(trigger)?.removeAttribute('data-open')
      header.removeAttribute('data-menu-open')
      current = null
      if (focusTrigger) trigger.focus()
    }
    const open = (trigger: HTMLButtonElement, focusFirst = false) => {
      cancel()
      if (current !== trigger) close()
      current = trigger
      trigger.setAttribute('aria-expanded', 'true')
      const panel = panelOf(trigger)
      panel?.setAttribute('data-open', '')
      header.setAttribute('data-menu-open', '')
      if (focusFirst && panel) window.requestAnimationFrame(() => focusables(panel)[0]?.focus())
    }

    const setSheet = (show: boolean, focusToggle = false) => {
      if (!toggle || !sheet) return
      toggle.setAttribute('aria-expanded', String(show))
      toggle.setAttribute('aria-label', (show ? toggle.dataset.labelClose : toggle.dataset.labelOpen) ?? '')
      sheet.toggleAttribute('data-open', show)
      header.toggleAttribute('data-sheet-open', show)
      document.documentElement.style.overflow = show ? 'hidden' : ''
      if (show) window.requestAnimationFrame(() => focusables(sheet)[0]?.focus())
      else if (focusToggle) toggle.focus()
    }

    const cleanups: Array<() => void> = []
    const on = <K extends keyof HTMLElementEventMap>(el: HTMLElement | Document | Window, type: K, fn: (event: HTMLElementEventMap[K]) => void, capture = false) => {
      el.addEventListener(type, fn as EventListener, capture)
      cleanups.push(() => el.removeEventListener(type, fn as EventListener, capture))
    }

    for (const trigger of triggers) {
      const item = trigger.closest<HTMLElement>('[data-s-item]')
      const panel = panelOf(trigger)
      if (!item || !panel) continue
      on(trigger, 'click', () => (current === trigger ? close() : open(trigger)))
      on(trigger, 'keydown', (event) => {
        if (event.key === 'ArrowDown' || ((event.key === 'Enter' || event.key === ' ') && current !== trigger)) {
          event.preventDefault()
          open(trigger, true)
        }
      })
      on(item, 'pointerenter', (event) => { if (event.pointerType === 'mouse') open(trigger) })
      on(item, 'pointerleave', (event) => {
        if (event.pointerType !== 'mouse' || current !== trigger) return
        cancel()
        timer = window.setTimeout(() => close(), CLOSE_DELAY)
      })
      on(panel, 'keydown', (event) => {
        const links = focusables(panel)
        const index = links.indexOf(document.activeElement as HTMLElement)
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          const step = event.key === 'ArrowDown' ? 1 : -1
          links[(index + step + links.length) % links.length]?.focus()
        } else if (event.key === 'Tab' && !event.shiftKey && index === links.length - 1) {
          event.preventDefault()
          links[0]?.focus()
        } else if (event.key === 'Home' || event.key === 'End') {
          event.preventDefault()
          links[event.key === 'Home' ? 0 : links.length - 1]?.focus()
        }
      })
      on(panel, 'click', (event) => { if ((event.target as HTMLElement).closest('a')) close() })
    }

    if (toggle && sheet) {
      on(toggle, 'click', () => setSheet(toggle.getAttribute('aria-expanded') !== 'true'))
      on(sheet, 'click', (event) => { if ((event.target as HTMLElement).closest('a')) setSheet(false) })
      const wide = window.matchMedia('(min-width: 1024px)')
      const onWide = () => { if (wide.matches) setSheet(false) }
      wide.addEventListener('change', onWide)
      cleanups.push(() => wide.removeEventListener('change', onWide))
    }

    on(document, 'keydown', (event) => {
      if (event.key !== 'Escape') return
      if (current) close(header.contains(document.activeElement))
      else if (toggle?.getAttribute('aria-expanded') === 'true') setSheet(false, true)
    })
    // Capture phase, so a page widget that stops propagation still closes the menu.
    on(document, 'pointerdown', (event) => { if (current && !header.contains(event.target as Node)) close() }, true)
    on(header, 'focusout', (event) => {
      if (current && !current.closest('[data-s-item]')?.contains(event.relatedTarget as Node | null)) close()
    })

    const onScroll = () => header.toggleAttribute('data-scrolled', window.scrollY > 8)
    onScroll()
    on(window, 'scroll', onScroll)

    header.setAttribute('data-ready', '')
    return () => {
      cancel()
      for (const cleanup of cleanups) cleanup()
      document.documentElement.style.overflow = ''
      header.removeAttribute('data-ready')
    }
  }, [])
  return null
}
