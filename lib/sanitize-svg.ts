/**
 * The one SVG sanitiser (pen test 2026-12-09 INJ-1 / SURF-GX-1): every
 * user-supplied SVG — workflow node icons, extension icons, app icons, form
 * and task uploads, community gallery screenshots — goes through it.
 *
 * It is a parser plus an allowlist, not a denylist of patterns:
 *  - the input is tokenised as strict XML (well-formed, matching end tags,
 *    quoted attributes, no DOCTYPE internal subset / CDATA / processing
 *    instructions, only the five XML entities and numeric references);
 *    anything else rejects the whole document (null);
 *  - the output is REBUILT from the tokens: only allowlisted SVG elements
 *    (no HTML or foreign elements, no namespace prefixes, no <style>,
 *    <script>, <foreignObject>, <use>, <image> or animation elements —
 *    a disallowed element is dropped with everything inside it), only
 *    allowlisted attributes (no style, class, event handlers or unknown
 *    names), href / xlink:href only as a local "#id", url() only as
 *    url(#id); every text and attribute value is re-escaped, so nothing the
 *    author typed can open a new tag in the HTML parser;
 *  - one size cap that rejects (never one that skips a pass).
 *
 * Pure and dependency-free so it runs on the server and in the browser.
 */

/** Allowed elements, by lower-cased name → the canonical (case-sensitive) SVG name. */
const ELEMENTS = new Map<string, string>(
  [
    'svg', 'g', 'a', 'defs', 'symbol', 'title', 'desc', 'metadata',
    'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
    'text', 'tspan', 'textPath',
    'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'pattern', 'marker',
    'filter', 'feBlend', 'feColorMatrix', 'feComponentTransfer', 'feComposite', 'feDisplacementMap',
    'feDropShadow', 'feFlood', 'feFuncA', 'feFuncB', 'feFuncG', 'feFuncR', 'feGaussianBlur',
    'feMerge', 'feMergeNode', 'feMorphology', 'feOffset', 'feTurbulence',
  ].map((name) => [name.toLowerCase(), name]),
)

/** Allowed attributes, by lower-cased name → canonical name. */
const ATTRIBUTES = new Map<string, string>(
  [
    'id', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
    'fx', 'fy', 'fr', 'd', 'points', 'pathLength', 'transform', 'preserveAspectRatio', 'version',
    'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
    'stroke-miterlimit', 'stroke-dasharray', 'stroke-dashoffset', 'stroke-opacity', 'opacity',
    'clip-path', 'clip-rule', 'mask', 'filter', 'color', 'display', 'visibility', 'vector-effect',
    'shape-rendering', 'paint-order', 'color-interpolation-filters',
    'marker-start', 'marker-mid', 'marker-end', 'markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY', 'orient',
    'offset', 'stop-color', 'stop-opacity', 'gradientUnits', 'gradientTransform', 'spreadMethod',
    'patternUnits', 'patternContentUnits', 'patternTransform', 'clipPathUnits', 'maskUnits', 'maskContentUnits',
    'filterUnits', 'primitiveUnits',
    'font-family', 'font-size', 'font-weight', 'font-style', 'text-anchor', 'dominant-baseline',
    'alignment-baseline', 'letter-spacing', 'word-spacing', 'text-decoration', 'dx', 'dy', 'rotate',
    'textLength', 'lengthAdjust', 'startOffset',
    'in', 'in2', 'result', 'stdDeviation', 'mode', 'operator', 'k1', 'k2', 'k3', 'k4', 'values', 'type',
    'tableValues', 'slope', 'intercept', 'amplitude', 'exponent', 'flood-color', 'flood-opacity',
    'baseFrequency', 'numOctaves', 'seed', 'stitchTiles', 'scale', 'xChannelSelector', 'yChannelSelector', 'radius',
    'role', 'aria-label', 'aria-hidden', 'focusable',
    // Prefixed names allowed (checked again below).
    'href', 'xlink:href', 'xmlns', 'xmlns:xlink', 'xml:space',
  ].map((name) => [name.toLowerCase(), name]),
)

const SVG_NS = 'http://www.w3.org/2000/svg'
const XLINK_NS = 'http://www.w3.org/1999/xlink'
const LOCAL_REF = /^#[A-Za-z_][\w.:-]*$/
const MAX_DEPTH = 64

const NAME = /[A-Za-z_][\w.:-]*/y
const SPACE = /\s*/y
const ATTR_VALUE = /"([^"<]*)"|'([^'<]*)'/y

class Reject extends Error {}

function escapeXml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }

/** Decode the XML entities (the five named ones and numeric references); anything else rejects. */
function decodeEntities(text: string): string {
  return text.replace(/&([^;\s&]*);?/g, (match, body: string) => {
    if (!match.endsWith(';')) throw new Reject('bare &')
    if (body in NAMED) return NAMED[body]
    const num = /^#(?:x([0-9a-f]{1,6})|([0-9]{1,7}))$/i.exec(body)
    if (!num) throw new Reject(`entity &${body};`)
    const code = num[1] ? parseInt(num[1], 16) : parseInt(num[2], 10)
    if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) throw new Reject('bad character reference')
    return String.fromCodePoint(code)
  })
}

/** A cleaned attribute value, or null to drop the attribute. */
function cleanAttribute(name: string, value: string, element: string): string | null {
  // Control characters (and the NUL / line-separator tricks) never belong in SVG attributes.
  const v = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u2028\u2029]/g, '')
  if (name === 'href' || name === 'xlink:href') return LOCAL_REF.test(v.trim()) ? v.trim() : null
  if (name === 'xmlns') return v === SVG_NS && element === 'svg' ? v : null
  if (name === 'xmlns:xlink') return v === XLINK_NS && element === 'svg' ? v : null
  if (name === 'xml:space') return v === 'preserve' || v === 'default' ? v : null
  // Paint / reference properties: url() only to a local #id.
  if (/url\s*\(/i.test(v)) {
    const refs = v.match(/url\s*\(([^)]*)\)/gi) ?? []
    if (!refs.every((ref) => /^url\s*\(\s*(['"]?)#[A-Za-z_][\w.:-]*\1\s*\)$/i.test(ref))) return null
  }
  // No scripting or style-escape sequences in any value.
  if (/javascript:|vbscript:|data:|expression\s*\(|[\\<>]/i.test(v)) return null
  return v
}

/**
 * A safe SVG document rebuilt from `raw`, or null when it is not one well-formed
 * <svg> document within `maxLength` characters.
 */
export function sanitizeSvg(raw: string, maxLength = 50_000): string | null {
  let input = String(raw ?? '').replace(/^\uFEFF/, '').trim()
  if (!input || input.length > maxLength) return null
  // An XML declaration and an external-only DOCTYPE (no internal subset) may precede the root.
  input = input.replace(/^<\?xml\s[^?<>]*\?>\s*/i, '').replace(/^<!DOCTYPE\s+svg(?:\s+(?:PUBLIC|SYSTEM)(?:\s+(?:"[^"<>[\]]*"|'[^'<>[\]]*'))+)?\s*>\s*/i, '')
  if (!/^<svg[\s/>]/.test(input)) return null
  try {
    return rebuild(input)
  } catch (e) {
    if (e instanceof Reject) return null
    throw e
  }
}

function rebuild(input: string): string | null {
  let out = ''
  let i = 0
  /** Open elements: the source name and whether it is being kept. */
  const stack: Array<{ name: string; keep: boolean }> = []
  let dropping = 0 // depth inside a dropped element
  let sawRoot = false

  const at = (re: RegExp): RegExpExecArray | null => { re.lastIndex = i; const m = re.exec(input); if (m) i = re.lastIndex; return m }

  while (i < input.length) {
    const lt = input.indexOf('<', i)
    const text = lt === -1 ? input.slice(i) : input.slice(i, lt)
    if (text) {
      if (!stack.length) { if (text.trim()) throw new Reject('text outside the root'); }
      else if (!dropping) out += escapeXml(decodeEntities(text))
      else decodeEntities(text)
    }
    if (lt === -1) break
    i = lt
    if (input.startsWith('<!--', i)) {
      const end = input.indexOf('-->', i + 4)
      if (end === -1) throw new Reject('unterminated comment')
      i = end + 3
      continue
    }
    if (input.startsWith('<!', i) || input.startsWith('<?', i)) throw new Reject('markup declaration / CDATA / processing instruction')
    if (input.startsWith('</', i)) {
      i += 2
      const name = at(NAME)
      if (!name) throw new Reject('bad end tag')
      at(SPACE)
      if (input[i] !== '>') throw new Reject('bad end tag')
      i++
      const open = stack.pop()
      if (!open || open.name !== name[0]) throw new Reject('mismatched end tag')
      if (open.keep) out += `</${ELEMENTS.get(open.name.toLowerCase())}>`
      else dropping--
      if (!stack.length) {
        if (input.slice(i).replace(/<!--[\s\S]*?-->/g, '').trim()) throw new Reject('content after the root')
        break
      }
      continue
    }
    // Start tag.
    i++
    const name = at(NAME)
    if (!name) throw new Reject('bad start tag')
    const tag = name[0]
    if (!stack.length && sawRoot) throw new Reject('second root')
    if (!stack.length && tag !== 'svg') throw new Reject('root is not <svg>')
    sawRoot = true
    const canonical = tag.includes(':') ? undefined : ELEMENTS.get(tag.toLowerCase())
    const keep = !dropping && canonical !== undefined
    const attrs: string[] = []
    const seen = new Set<string>()
    for (;;) {
      const space = at(SPACE)
      if (input.startsWith('/>', i) || input[i] === '>') break
      if (!space || !space[0]) throw new Reject('attributes need white space between them')
      const attr = at(NAME)
      if (!attr) throw new Reject('bad attribute')
      at(SPACE)
      if (input[i] !== '=') throw new Reject('attribute without a value')
      i++
      at(SPACE)
      const quoted = at(ATTR_VALUE)
      if (!quoted) throw new Reject('unquoted attribute value')
      const key = attr[0].toLowerCase()
      if (seen.has(key)) throw new Reject('duplicate attribute')
      seen.add(key)
      const value = decodeEntities(quoted[1] ?? quoted[2] ?? '')
      if (!keep) continue
      const attrName = ATTRIBUTES.get(key)
      if (!attrName) continue
      const clean = cleanAttribute(attrName, value, canonical!)
      if (clean !== null) attrs.push(` ${attrName}="${escapeXml(clean)}"`)
    }
    const selfClosing = input.startsWith('/>', i)
    i += selfClosing ? 2 : 1
    if (keep) out += `<${canonical}${attrs.join('')}${selfClosing ? '/>' : '>'}`
    if (selfClosing) {
      if (!stack.length) break // <svg/>: an empty root
      continue
    }
    stack.push({ name: tag, keep })
    if (!keep) dropping++
    if (stack.length > MAX_DEPTH) throw new Reject('nested too deeply')
  }
  if (stack.length) throw new Reject('unclosed element')
  return out.trim() || null
}

/**
 * A data: URL for drawing a sanitised SVG through <img> or a CSS mask (never
 * inline HTML: scripts and HTML never run in an image). Adds the namespace
 * declarations a standalone SVG image needs.
 */
export function svgDataUrl(cleanSvg: string): string {
  let svg = cleanSvg
  if (!/^<svg\b[^>]*\sxmlns="/.test(svg)) svg = svg.replace(/^<svg\b/, `<svg xmlns="${SVG_NS}"`)
  if (/\sxlink:href="/.test(svg) && !/^<svg\b[^>]*\sxmlns:xlink="/.test(svg)) svg = svg.replace(/^<svg\b/, `<svg xmlns:xlink="${XLINK_NS}"`)
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}
