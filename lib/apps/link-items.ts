/**
 * A record field's list of links / files for the "gallery" and "links"
 * formats (pure, client-safe; __tests__/apps-gallery-links.test.ts): items
 * are URLs or objects with url / downloadUrl / href / src and name /
 * fileName / title; only https and same-site (/…) links are kept, at most 50.
 */
import { resolveStorageUrl } from '@/lib/storage/refs'

export interface LinkItem { url: string; name: string; image: boolean }

const SAFE = /^(https:\/\/|\/(?!\/))/i
const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|bmp)(\?|#|$)/i

export function linkItems(value: unknown): LinkItem[] {
  const list = Array.isArray(value) ? value : value === null || value === undefined || value === '' ? [] : typeof value === 'string' && value.includes(',') && !value.trim().startsWith('http') ? value.split(',') : [value]
  const out: LinkItem[] = []
  for (const raw of list.slice(0, 50)) {
    const o = raw && typeof raw === 'object' ? raw as Record<string, unknown> : null
    const stored = String(o ? (o.url ?? o.downloadUrl ?? o.href ?? o.src ?? '') : raw ?? '').trim()
    // A stored confidential file (e.g. a legacy public task-files URL) opens through its authorised route.
    const url = stored ? resolveStorageUrl(stored) : stored
    if (!url || !SAFE.test(url) || out.some((x) => x.url === url)) continue
    let last = url.split(/[?#]/)[0].split('/').pop() ?? ''
    try { last = decodeURIComponent(last) } catch { /* keep as is */ }
    const path = last.split('/').pop() || url
    const name = String(o ? (o.name ?? o.fileName ?? o.title ?? path) : path).slice(0, 120)
    const type = String(o?.contentType ?? o?.type ?? o?.mime ?? '')
    out.push({ url, name, image: /^image\//i.test(type) || IMAGE.test(url) })
  }
  return out
}
