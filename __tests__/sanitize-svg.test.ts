import { describe, it, expect } from 'vitest'
import { sanitizeSvg } from '@/lib/sanitize-svg'

describe('sanitizeSvg', () => {
  it('keeps plain vector markup', () => {
    const svg = '<svg viewBox="0 0 24 24"><path d="M2 2h20v20H2z" fill="#fff"/></svg>'
    expect(sanitizeSvg(svg)).toBe(svg)
  })
  it('rejects non-svg input', () => {
    expect(sanitizeSvg('<div>hi</div>')).toBeNull()
    expect(sanitizeSvg('')).toBeNull()
  })
  it('strips script elements and event handlers', () => {
    const dirty = '<svg onload="alert(1)"><script>alert(2)</script><path onclick="x()" d="M0 0"/></svg>'
    const clean = sanitizeSvg(dirty)!
    expect(clean).not.toContain('script')
    expect(clean).not.toContain('onload')
    expect(clean).not.toContain('onclick')
    expect(clean).toContain('<path')
  })
  it('strips foreignObject, use, and javascript hrefs', () => {
    const dirty = '<svg><foreignObject><body/></foreignObject><use xlink:href="javascript:x"/><a href="javascript:alert(1)"><circle r="2"/></a></svg>'
    const clean = sanitizeSvg(dirty)!
    expect(clean).not.toContain('foreignObject')
    expect(clean).not.toContain('<use')
    expect(clean).not.toContain('javascript:')
    expect(clean).toContain('<circle')
  })
  it('strips payloads hidden in comments', () => {
    const dirty = '<svg><!-- <script> --><rect width="2"/><!-- </script> --></svg>'
    expect(sanitizeSvg(dirty)).toBe('<svg><rect width="2"/></svg>')
  })
})

describe('sanitizeSvg hardening (QA 2026-11-24)', () => {
  const vectors = [
    '<svg/onload=alert(1)><path d="M0 0"/></svg>',
    '<svg><rect x=""onclick="alert(1)"/></svg>',
    '<svg><a href="&#106;avascript:alert(1)"><circle r="2"/></a></svg>',
    '<svg><a href=javascript:alert(1)><circle r="2"/></a></svg>',
    '<svg><a href=" javascript:alert(1)"><circle r="2"/></a></svg>',
    '<svg><a><set attributeName="href" to="javascript:alert(1)"/><circle r="2"/></a></svg>',
    '<svg><a><animate attributeName="href" values="javascript:alert(1)"></animate><circle r="2"/></a></svg>',
    '<svg><image href="https://evil.example/x.svg"/></svg>',
    '<svg onmouseover = "alert(1)" ><path d="M0 0"/></svg>',
  ]
  it.each(vectors)('neutralises %s', (dirty) => {
    const clean = sanitizeSvg(dirty) ?? ''
    expect(clean).not.toMatch(/\son[a-z]+\s*=|[/"']on[a-z]+\s*=/i)
    expect(clean).not.toMatch(/javascript|&#106;|evil\.example/i)
    expect(clean).not.toMatch(/<(set|animate)\b/i)
  })
  it('keeps same-document fragment links', () => {
    const svg = '<svg><defs><linearGradient id="g"/></defs><a href="#g"><rect fill="url(#g)"/></a></svg>'
    expect(sanitizeSvg(svg)).toBe(svg)
  })
})

/**
 * Pen test 2026-12-09 (INJ-1, SURF-GX-1): the sanitiser is a strict XML parse
 * plus an allowlist rebuild. These are the reported bypasses and the class
 * rules: nothing outside the SVG allowlist survives, at any size.
 */
describe('sanitizeSvg allowlist rebuild (pen test 2026-12-09)', () => {
  const pad = '<rect width="1" height="1" fill="#000"/>'.repeat(1400) // > 50k characters
  const PAYLOADS: Record<string, string> = {
    metaRefresh: '<svg><p></p><meta http-equiv="refresh" content="0;url=https://attacker.example/phish"></svg>',
    overlay: '<svg><p style="position:fixed;inset:0;z-index:99999;background:#fff">Session expired. <a>Sign in</a></p></svg>',
    formaction: '<svg><p></p><form><button formaction="javascript:alert(document.domain)">Continue</button></form></svg>',
    cssBeacon: '<svg><rect style="fill:url(https://attacker.example/beacon)"/></svg>',
    prefixedScript: `<svg xmlns="http://www.w3.org/2000/svg" xmlns:s="http://www.w3.org/2000/svg">${pad}<s:script>alert(document.domain)</s:script></svg>`,
    prefixedHref: `<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink">${pad}<a x:href="javascript:alert(1)"><text y="20">x</text></a></svg>`,
    slashOnload: `<svg xmlns="http://www.w3.org/2000/svg"/onload="alert(document.domain)">${pad}</svg>`,
    nestedScript: `<svg xmlns="http://www.w3.org/2000/svg">${pad}<scr<script></script>ipt>alert(1)</scr<script></script>ipt></svg>`,
    spacedHref: `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">${pad}<a xlink:href = "javascript:alert(1)"><text>x</text></a></svg>`,
    tabHref: `<svg xmlns="http://www.w3.org/2000/svg">${pad}<a\thref="javascript:alert(1)"><text>x</text></a></svg>`,
    slashHref: `<svg xmlns="http://www.w3.org/2000/svg">${pad}<a/href="javascript:alert(1)"><text>x</text></a></svg>`,
    styleElement: '<svg><style>@import url(https://evil.example/x.css); rect{fill:red}</style><rect/></svg>',
    classHook: '<svg><rect class="fixed inset-0 z-50"/></svg>',
    foreignHtml: '<svg><foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="alert(1)"/></div></foreignObject></svg>',
    cdata: '<svg><![CDATA[<script>alert(1)</script>]]></svg>',
    doctypeEntity: '<!DOCTYPE svg [<!ENTITY x "<script>alert(1)</script>">]><svg>&x;</svg>',
    entityText: '<svg><text>&lt;img src=x onerror=alert(1)&gt;</text></svg>',
    dataHref: '<svg><a href="data:text/html,<script>alert(1)</script>"><rect/></a></svg>',
  }
  const ALLOWED = new Set(['svg', 'g', 'a', 'defs', 'symbol', 'title', 'desc', 'metadata', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'textPath', 'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern', 'marker', 'filter'])

  it.each(Object.entries(PAYLOADS))('neutralises %s', (_name, dirty) => {
    const clean = sanitizeSvg(dirty, 100_000)
    if (clean === null) return // refused outright
    // Only allowlisted SVG elements, no prefixes.
    for (const [, tag] of clean.matchAll(/<\/?([^\s/>]+)/g)) expect(ALLOWED.has(tag) || /^fe[A-Z]/.test(tag)).toBe(true)
    // Tags carry only allowlisted attributes (the SVG / XLink namespace declarations aside).
    const tags = (clean.match(/<[^>]*>/g) ?? []).join(' ').replace(/\sxmlns(:xlink)?="http:\/\/www\.w3\.org\/(2000\/svg|1999\/xlink)"/g, '')
    expect(tags).not.toMatch(/\son[a-z]+=|\sstyle=|\sclass=|javascript:|data:|https?:/i)
    // Every href is a local fragment.
    for (const [, href] of clean.matchAll(/href="([^"]*)"/g)) expect(href.startsWith('#')).toBe(true)
  })

  it('escapes text so it can never open a tag', () => {
    expect(sanitizeSvg(PAYLOADS.entityText)).toBe('<svg><text>&lt;img src=x onerror=alert(1)&gt;</text></svg>')
  })

  it('applies every rule at any size (no threshold that skips a pass)', () => {
    const big = sanitizeSvg(PAYLOADS.prefixedScript, 100_000)!
    expect(big).not.toContain('script')
    expect(big.length).toBeGreaterThan(50_000)
    expect(sanitizeSvg(PAYLOADS.prefixedScript)).toBeNull() // over the default cap: refused, not passed through
  })

  it('keeps ordinary icons (gradients, transforms, xlink fragment refs)', () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24"><defs><radialGradient id="r"><stop offset="0" stop-color="#f00"/></radialGradient></defs><g transform="translate(1 1)"><circle cx="12" cy="12" r="10" fill="url(#r)"/><textPath xlink:href="#r">hi</textPath></g></svg>'
    expect(sanitizeSvg(svg)).toBe(svg)
  })

  it('refuses malformed documents', () => {
    for (const bad of ['<svg><rect></svg>', '<svg><rect x=1/></svg>', '<svg></svg><svg></svg>', '<svg>&nbsp;</svg>', '<svg><?php x ?></svg>']) {
      expect(sanitizeSvg(bad)).toBeNull()
    }
  })

  it('svgDataUrl gives a standalone image URL', async () => {
    const { svgDataUrl } = await import('@/lib/sanitize-svg')
    const url = svgDataUrl('<svg><a xlink:href="#x"><rect/></a></svg>')
    expect(url.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    const doc = decodeURIComponent(url.split(',')[1])
    expect(doc).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(doc).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"')
  })
})

describe('user SVG is never inlined into HTML', () => {
  it('no component passes an SVG to dangerouslySetInnerHTML', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs')
    const { join } = await import('node:path')
    const offenders: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name)
        if (statSync(path).isDirectory()) { if (name !== 'node_modules') walk(path); continue }
        if (!/\.tsx$/.test(name)) continue
        const src = readFileSync(path, 'utf8')
        for (const m of src.matchAll(/dangerouslySetInnerHTML=\{\{\s*__html:\s*([^}]*)\}\}/g)) {
          if (/svg|icon/i.test(m[1])) offenders.push(`${path}: ${m[1].trim()}`)
        }
      }
    }
    walk(join(process.cwd(), 'components'))
    walk(join(process.cwd(), 'app'))
    expect(offenders).toEqual([])
  })
})
