'use client'

import { useMemo, type CSSProperties } from 'react'
import { sanitizeSvg, svgDataUrl } from '@/lib/sanitize-svg'
import { cn } from '@/lib/utils'

/**
 * A user-supplied SVG drawn safely: sanitised (lib/sanitize-svg.ts) and then
 * shown through <img> (`mode="image"`, keeps its colours) or as a CSS mask
 * filled with the text colour (`mode="tint"`, a monochrome icon that follows
 * the theme). Never inlined into the page's HTML (pen test 2026-12-09 INJ-1).
 */
export function SvgImage({ svg, mode = 'image', className, style }: {
  svg: string | null | undefined
  mode?: 'image' | 'tint'
  className?: string
  style?: CSSProperties
}) {
  const url = useMemo(() => {
    const clean = svg ? sanitizeSvg(svg) : null
    return clean ? svgDataUrl(clean) : null
  }, [svg])
  if (!url) return null
  if (mode === 'tint') {
    const mask = `url("${url}") center / contain no-repeat`
    return <span aria-hidden className={cn('inline-block shrink-0', className)} style={{ backgroundColor: 'currentColor', mask, WebkitMask: mask, ...style }} />
  }
  // eslint-disable-next-line @next/next/no-img-element -- a data: URL; next/image adds nothing here
  return <img aria-hidden alt="" src={url} className={cn('inline-block shrink-0 object-contain', className)} style={style} />
}
