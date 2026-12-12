/**
 * The public site's copy rules (content/messaging.md), enforced on every
 * string in lib/site-copy: no em or en dashes, no banned marketing words,
 * no maturity labels, no vanity numbers, no cloud-tier wording, USD only,
 * and sentence-case headings and buttons.
 */
import { describe, expect, it } from 'vitest'
import { ALL_SITE_COPY } from '@/lib/site-copy'

type Found = { path: string; key: string; value: string }

function strings(value: unknown, path: string, key = ''): Found[] {
  if (typeof value === 'string') return [{ path, key, value }]
  if (Array.isArray(value)) return value.flatMap((item, index) => strings(item, `${path}[${index}]`, key))
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([k, v]) => strings(v, `${path}.${k}`, k))
  return []
}

const ALL = strings(ALL_SITE_COPY, 'copy')
/** URLs, screenshot names and code snippets are not prose. */
const PROSE = ALL.filter(({ key, value }) => !['href', 'path', 'shot', 'snippet'].includes(key) && !/^(https?:|\/)/.test(value))

const BANNED: RegExp[] = [
  /—/, /–/,
  /\bseamless/i, /\beffortless/i, /\bunlock/i, /\bsupercharge/i, /\brevolution/i, /game-changing/i, /next-generation/i, /cutting-edge/i, /the future of/i,
  /\bbeta\b/i, /production-ready/i, /∞/, /\bunlimited\b/i, /\bstart free\b/i,
  /\bNZD\b/, /NZ\$/, /enterprise-grade/i, /\bUserTasks Cloud\b/, /\bour cloud\b/i, /\bcloud edition\b/i,
  /\bit'?s not .+, it'?s\b/i,
  /\bTODO\b/,
]

describe('site copy rules', () => {
  it('has copy to check', () => {
    expect(PROSE.length).toBeGreaterThan(100)
  })

  it('uses no em dashes, banned words, maturity labels or cloud-tier wording', () => {
    const hits = PROSE.filter(({ value }) => BANNED.some((re) => re.test(value)))
    expect(hits).toEqual([])
  })

  it('uses USD for any amount of money', () => {
    const money = PROSE.filter(({ value }) => /[$€£]\s?\d/.test(value) && !/\$\d[\d,.]*( USD)?/.test(value))
    expect(money).toEqual([])
  })

  it('writes headings, titles and button labels in sentence case', () => {
    // Proper nouns that may be capitalised mid-heading.
    const proper = /^(UserTasks|Apache-2\.0|SAML|OIDC|LDAP|SCIM|SBOM|SIEM|AI|API|REST|MCP|CLI|SDK|TypeScript|GitHub|Docker|Kubernetes|AWS|Azure|Google|Cloud|Ollama|SharePoint|Nintex|InfoPath|Server|Infrastructure|Processing|PO|IT|CapEx|Active|Directory|OData|OpenAPI|Sigstore|Try|Platform|Deployment|Security|Docs|Excel|Power|BI|Entra|ID|Okta|Workspace|Fonts)[.,:?]?$/
    const labels = PROSE.filter(({ key }) => ['heading', 'title', 'label', 'name', 'submit'].includes(key))
    // Each sentence may start with a capital; later words only if they are proper nouns.
    const bad = labels.filter(({ value }) => value.split(/(?<=[.?!])\s+/).some((sentence) => sentence.split(/\s+/).slice(1).some((word) => /^[A-Z][a-z]/.test(word) && !proper.test(word))))
    expect(bad).toEqual([])
  })

  it('keeps "modernise" short and names the paid SharePoint extension once', () => {
    const modernise = ALL_SITE_COPY.home.HOME_MODERNISE
    expect(modernise.rows.length).toBeLessThanOrEqual(4)
    const text = strings(modernise, 'm').map(({ value }) => value).join(' ')
    expect(text.match(/\bpaid\b/gi)?.length).toBe(1)
    expect(modernise.rows.every((row) => row.links.length > 0 && row.links.every((link) => link.href.startsWith('/')))).toBe(true)
  })

  it('keeps the homepage FAQ to five questions', () => {
    expect(ALL_SITE_COPY.home.HOME_PROOF.faqs.length).toBeLessThanOrEqual(5)
  })

  it('draws the gradient on the hero headline\'s closing words only', () => {
    const { heading, headingAccent } = ALL_SITE_COPY.home.HOME_HERO
    expect(headingAccent.length).toBeGreaterThan(0)
    expect(heading.endsWith(headingAccent)).toBe(true)
    expect(headingAccent.length).toBeLessThan(heading.length)
  })
})
