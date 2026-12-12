import Image from 'next/image'
import { SCREENSHOTS } from '@/lib/docs/screenshots'
import type { ScreenshotName } from '@/lib/docs/screenshot-names'

/**
 * The one frame for product screenshots on the public site: hairline border,
 * one soft shadow, a quiet window bar with an optional address. `crop` shows
 * a 16:10 window onto the top left of tall screenshots.
 */
export function Screenshot({ name, alt, url, crop = false, priority = false, caption, sizes = '(min-width: 1216px) 760px, 100vw' }: { name: ScreenshotName; alt: string; url?: string; crop?: boolean; priority?: boolean; caption?: string; sizes?: string }) {
  return (
    <figure style={{ margin: 0 }}>
      <div className="s-frame">
        <div className="s-frame-bar" aria-hidden="true"><span /><span /><span />{url && <code className="s-frame-url">{url}</code>}</div>
        <div className={crop ? 's-frame-crop' : undefined}>
          <Image src={SCREENSHOTS[name]} alt={alt} sizes={sizes} priority={priority} placeholder="blur" />
        </div>
      </div>
      {caption && <figcaption className="s-caption">{caption}</figcaption>}
    </figure>
  )
}
