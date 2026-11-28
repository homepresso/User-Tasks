/**
 * XML → JSON for the AWS Query / EC2 / REST-XML protocols (EC2, IAM, STS,
 * Auto Scaling, CloudFormation, RDS, CloudWatch, S3 bucket APIs).
 *
 * A small tokenizer, not a regex walk: EC2 nests same-name elements
 * (reservationSet > item > instancesSet > item), which a non-greedy
 * `<tag>…</tag>` match cannot handle.
 *
 *  - Text-only elements become strings (entities decoded, CDATA kept).
 *  - Elements with children become objects; a repeated child name becomes
 *    an array.
 *  - List wrappers become arrays: an element whose children are all
 *    `member` (Query protocol) or all `item` (EC2) is replaced by the list
 *    of those children, so `<Users><member>…</member></Users>` → `Users: […]`.
 *    An empty element whose name ends in `Set` (EC2 lists) becomes [].
 *  - Attributes and namespaces are dropped (AWS responses carry no data in
 *    them), as are comments, processing instructions and DOCTYPEs.
 *
 * Input size is bounded by the caller (readCappedBody); depth is capped here.
 */
/* eslint-disable @typescript-eslint/no-explicit-any -- AWS response JSON is free-form */

const MAX_DEPTH = 64

export function decodeXmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-fA-F]+|#\d+|lt|gt|quot|apos|amp);/g, (_, entity: string) => {
    if (entity === 'lt') return '<'
    if (entity === 'gt') return '>'
    if (entity === 'quot') return '"'
    if (entity === 'apos') return "'"
    if (entity === 'amp') return '&'
    const code = entity.startsWith('#x') ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10)
    try { return String.fromCodePoint(code) } catch { return '' }
  })
}

interface XmlNode { name: string; children: XmlNode[]; text: string }

function localName(name: string): string {
  const colon = name.indexOf(':')
  return colon >= 0 ? name.slice(colon + 1) : name
}

/** Parse into a node tree; throws on malformed input. */
export function parseXmlTree(xml: string): XmlNode {
  const root: XmlNode = { name: '#document', children: [], text: '' }
  const stack: XmlNode[] = [root]
  let i = 0
  const n = xml.length
  while (i < n) {
    const lt = xml.indexOf('<', i)
    if (lt < 0) {
      stack[stack.length - 1].text += decodeXmlEntities(xml.slice(i))
      break
    }
    if (lt > i) stack[stack.length - 1].text += decodeXmlEntities(xml.slice(i, lt))
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4)
      if (end < 0) throw new Error('Unterminated XML comment')
      i = end + 3
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9)
      if (end < 0) throw new Error('Unterminated CDATA section')
      stack[stack.length - 1].text += xml.slice(lt + 9, end)
      i = end + 3
    } else if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2)
      if (end < 0) throw new Error('Unterminated XML declaration')
      i = end + 2
    } else if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2)
      if (end < 0) throw new Error('Unterminated XML declaration')
      i = end + 1
    } else if (xml[lt + 1] === '/') {
      const end = xml.indexOf('>', lt + 2)
      if (end < 0) throw new Error('Unterminated closing tag')
      const name = localName(xml.slice(lt + 2, end).trim())
      const open = stack.pop()
      if (!open || open === root || open.name !== name) throw new Error(`Mismatched closing tag </${name}>`)
      i = end + 1
    } else {
      // Opening or self-closing tag; attribute values may contain '>'.
      let j = lt + 1
      let quote: string | null = null
      while (j < n) {
        const c = xml[j]
        if (quote) { if (c === quote) quote = null }
        else if (c === '"' || c === "'") quote = c
        else if (c === '>') break
        j++
      }
      if (j >= n) throw new Error('Unterminated tag')
      const raw = xml.slice(lt + 1, j)
      const selfClosing = raw.endsWith('/')
      const name = localName((selfClosing ? raw.slice(0, -1) : raw).trim().split(/\s/, 1)[0] ?? '')
      if (!name) throw new Error('Empty tag name')
      const node: XmlNode = { name, children: [], text: '' }
      stack[stack.length - 1].children.push(node)
      if (!selfClosing) {
        if (stack.length > MAX_DEPTH) throw new Error('XML nesting is too deep')
        stack.push(node)
      }
      i = j + 1
    }
  }
  if (stack.length !== 1) throw new Error(`Unclosed tag <${stack[stack.length - 1].name}>`)
  return root
}

function toValue(node: XmlNode): any {
  if (node.children.length === 0) {
    if (!node.text.trim() && /Set$/.test(node.name)) return []
    return node.text.trim() === '' ? '' : node.text
  }
  const names = new Set(node.children.map((c) => c.name))
  if (names.size === 1 && (names.has('member') || names.has('item'))) {
    return node.children.map(toValue)
  }
  const out: Record<string, any> = {}
  for (const child of node.children) {
    const value = toValue(child)
    if (Object.prototype.hasOwnProperty.call(out, child.name)) {
      if (!Array.isArray(out[child.name]) || !(out as any)[`__list_${child.name}`]) {
        out[child.name] = [out[child.name]]
        Object.defineProperty(out, `__list_${child.name}`, { value: true, enumerable: false })
      }
      out[child.name].push(value)
    } else {
      out[child.name] = value
    }
  }
  return out
}

/** Parse an AWS XML document: `{ RootName: value }`. */
export function parseAwsXml(xml: string): Record<string, any> {
  const tree = parseXmlTree(xml)
  const root = tree.children[0]
  if (!root) return {}
  return { [root.name]: toValue(root) }
}

/** A value AWS may return as one object, a list, or empty. */
export function asArray<T = any>(value: T | T[] | null | undefined | ''): T[] {
  if (value === null || value === undefined || value === '') return []
  return Array.isArray(value) ? value : [value]
}

/** Escape text for an XML body (S3 configuration documents). */
export function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}
