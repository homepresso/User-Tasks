/**
 * Shapes for the public site's copy (lib/site-copy). Pages and shared
 * marketing components read these modules instead of hard-coding text, so
 * the copy can be reviewed in one place and checked by
 * __tests__/site-copy-rules.test.ts (no em dashes, no banned words, no
 * maturity badges, no invented numbers, USD only).
 *
 * Positioning, pillars and the copy rules: content/messaging.md.
 */

export type Link = { label: string; href: string }

/** A page's <title>, meta description and social title (lib/seo/site.ts pageMetadata). */
export type PageMeta = { path: string; title: string; description: string; socialTitle?: string }

export type Faq = { question: string; answer: string }

/** A heading with an optional short intro. Headings are sentence case. */
export type Block = { heading: string; intro?: string }

/** A titled item: grid cell, tab, deployment option, table row. */
export type Item = { title: string; body: string; href?: string }
