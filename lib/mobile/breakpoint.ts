/**
 * What counts as a phone for the app shell (bottom tab bar, menu sheet, phone
 * layouts): narrower than Tailwind's `md` (768px), or a touch screen that is
 * short — a phone turned sideways (e.g. 844x390) is wider than 768px but is
 * still a phone. Tablets (touch, but taller than 500px) keep the desktop shell.
 *
 * The same rule drives the CSS: app/globals.css redefines the `md` and
 * `max-md` variants with these queries, so `md:` styles never apply to a
 * phone in landscape. Keep the two in sync (__tests__/mobile-ux.test.ts).
 */
export const PHONE_MAX_WIDTH = 767
export const PHONE_LANDSCAPE_MAX_HEIGHT = 500

/** The media query for "phone" (matchMedia). */
export const PHONE_MEDIA_QUERY = `(max-width: ${PHONE_MAX_WIDTH}px), (pointer: coarse) and (max-height: ${PHONE_LANDSCAPE_MAX_HEIGHT}px)`

/** The same rule as a function (tests, and anywhere the numbers are known). */
export function isPhoneViewport({ width, height, coarse }: { width: number; height: number; coarse: boolean }): boolean {
  return width <= PHONE_MAX_WIDTH || (coarse && height <= PHONE_LANDSCAPE_MAX_HEIGHT)
}
