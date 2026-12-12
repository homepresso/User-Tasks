/**
 * The public site's copy, one module per page (positioning and rules:
 * content/messaging.md). `ALL_SITE_COPY` feeds __tests__/site-copy-rules.test.ts.
 */
import * as closing from './closing'
import * as deployment from './deployment'
import * as enterprise from './enterprise'
import * as home from './home'
import * as nav from './nav'
import * as openSource from './open-source'
import * as security from './security'
import * as shared from './shared'
import * as signIn from './sign-in'
import * as tryPage from './try'

export * from './closing'
export * from './deployment'
export * from './enterprise'
export * from './home'
export * from './nav'
export * from './open-source'
export * from './security'
export * from './shared'
export * from './sign-in'
export * from './try'
export type * from './types'

export const ALL_SITE_COPY = { shared, nav, closing, home, try: tryPage, deployment, security, openSource, enterprise, signIn } as const
