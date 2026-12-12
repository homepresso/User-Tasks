import { CTA } from './shared'
import type { Link } from './types'

/**
 * The brand panel beside the signed-out pages (app/(auth)/layout.tsx):
 * sign in, password reset, check your email, confirm and first-run setup.
 *
 * Two versions. `cloud` is usertasks.com, the Try UserTasks sandbox (open
 * sign-up, workspaces never deleted automatically; wording from try.ts).
 * `selfHosted` is every other install, where the same pages are a company's
 * own sign-in: neutral, no sandbox or sign-up wording, no links to the
 * marketing site.
 */

export type SignInBrand = {
  /** One line under the wordmark (the only copy in the compact phone header). */
  tagline: string
  heading: string
  /** The heading's closing words, drawn in GradientText. Must end `heading`. */
  headingAccent: string
  intro: string
  points: string[]
  footnote: string
  link?: Link
}

export const SIGN_IN_BRAND: { cloud: SignInBrand; selfHosted: SignInBrand } = {
  cloud: {
    tagline: 'Try UserTasks, the free online sandbox',
    heading: 'Try UserTasks before you deploy it.',
    headingAccent: 'before you deploy it.',
    intro: 'Your own sandbox workspace on usertasks.com. Build forms, workflows and apps, invite colleagues, and see whether UserTasks fits before you install it on your own infrastructure.',
    points: [
      'The full product: forms, workflows, tasks, data tables, reports and integrations',
      'Ready-made apps from the gallery that you can change',
      'Free, no credit card, and your workspace is never deleted automatically',
    ],
    footnote: 'For evaluation only: please do not add production or confidential data.',
    link: { label: 'Deploy it yourself', href: CTA.deploy.href },
  },
  selfHosted: {
    tagline: 'Forms, workflows and apps for your organisation',
    heading: 'The workflow platform inside your own walls.',
    headingAccent: 'inside your own walls.',
    intro: 'Sign in to your organisation\'s workspace to build and run forms, workflows and apps, and to work the tasks assigned to you.',
    points: [
      'Tasks and approvals in one list',
      'Forms, workflows, data tables and reports',
      'Runs on infrastructure your organisation controls',
    ],
    footnote: 'Open source under Apache-2.0.',
  },
}

/** The brand panel's copy for this deployment: the sandbox on usertasks.com, neutral everywhere else. */
export function signInBrand(cloud: boolean): SignInBrand {
  return cloud ? SIGN_IN_BRAND.cloud : SIGN_IN_BRAND.selfHosted
}
