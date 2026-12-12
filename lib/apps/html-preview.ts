/**
 * HTML from an API shown as it would look (email templates, campaign
 * previews): the `html` field format renders it in an iframe that can't run
 * anything (pure, client-safe; __tests__/apps-html-preview.test.ts):
 *  - sandbox without allow-scripts / allow-same-origin / allow-forms: no
 *    script runs, the frame has an opaque origin (no cookies, no access to
 *    the page), forms can't submit; links open in a new tab only;
 *  - a Content-Security-Policy in the document: no scripts, frames, objects,
 *    connections or form targets; images, fonts and styles over https / data;
 *  - and the markup itself is cleaned first: script-like elements, event
 *    handler attributes, javascript: / vbscript: / data:text URLs, <base>,
 *    <meta http-equiv> and frames removed (defence in depth).
 */

export const HTML_PREVIEW_MAX = 300_000
export const HTML_PREVIEW_SANDBOX = 'allow-popups allow-popups-to-escape-sandbox'
const CSP = "default-src 'none'; img-src https: data:; style-src 'unsafe-inline' https:; font-src https: data:; media-src https:; form-action 'none'; frame-src 'none'; base-uri 'none'"

/** The markup with everything that could run, navigate or embed removed. */
export function cleanPreviewHtml(html: string): string {
  return String(html ?? '').slice(0, HTML_PREVIEW_MAX)
    .replace(/<\s*(script|iframe|frame|frameset|object|embed|applet|noscript|template|portal)\b[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
    .replace(/<\s*\/?\s*(script|iframe|frame|frameset|object|embed|applet|portal|base|form|input|button|textarea|select|link)\b[^>]*>/gi, '')
    .replace(/<\s*meta\b[^>]*http-equiv[^>]*>/gi, '')
    .replace(/\s+on[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\b(href|src|action|formaction|xlink:href|background)\s*=\s*("|')?\s*(javascript|vbscript|data:text\/html)[^"'>\s]*("|')?/gi, '$1="#"')
}

/** The iframe's srcdoc: the CSP, links to a new tab, then the cleaned markup. */
export function htmlPreviewDoc(html: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}"><base target="_blank"><style>body{margin:12px;font-family:system-ui,sans-serif;color:#111;background:#fff}img{max-width:100%;height:auto}</style></head><body>${cleanPreviewHtml(html)}</body></html>`
}
