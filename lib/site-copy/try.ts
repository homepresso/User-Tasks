import { CTA, DEPLOY_HREF } from './shared'
import type { Block, Faq, Item, Link, PageMeta } from './types'

/**
 * /try: Try UserTasks, the free online sandbox for evaluating the product
 * before you deploy it yourself. Not a product tier. Workspaces are kept
 * (never auto-deleted); never promise data resets. The sign-up form lives
 * here (Phase 4 moves it from /start, which 301s to /try).
 */

export const TRY_META: PageMeta = {
  path: '/try',
  title: 'Try UserTasks: a free online sandbox | UserTasks',
  description: 'Evaluate UserTasks in a free online sandbox: sample apps, the visual designers and the agent. When you are ready, deploy the same product on your own infrastructure.',
}

export const TRY_HERO = {
  heading: 'Try UserTasks before you deploy it.',
  intro: 'Get your own sandbox workspace on usertasks.com in a minute. Build forms, workflows and apps, invite colleagues, and see whether UserTasks fits before you install it on your own infrastructure.',
}

export const TRY_INCLUDES: Block & { items: Item[] } = {
  heading: 'What you get',
  items: [
    { title: 'Your own workspace', body: 'A private workspace with the full product: forms, workflows, tasks, data tables, reports and integrations.' },
    { title: 'Ready-made apps', body: 'Install sample apps from the gallery, such as an IT service desk or employee onboarding, and change anything.' },
    { title: 'The agent', body: 'Describe a process and watch the agent draft the table, forms, workflow and report for you to review.' },
    { title: 'Your colleagues', body: 'Invite the people who would build and use the apps, with roles and permissions from the start.' },
  ],
}

export const TRY_LIMITS: Block & { items: string[] } = {
  heading: 'What the sandbox is for',
  intro: 'Try UserTasks is for evaluation.',
  items: [
    'Do not put production or confidential data in it.',
    'Your workspace is kept. It is never deleted automatically, so you can come back to it.',
    'There is no SLA for the sandbox. For production, run UserTasks on your own infrastructure.',
  ],
}

export const TRY_NEXT: Block & { steps: Item[]; deploy: Link; talk: Link } = {
  heading: 'When you are ready to run it yourself',
  intro: 'The sandbox runs the same product you deploy. Nothing you build is lost.',
  steps: [
    { title: 'Export your apps', body: 'Export the workspace as config as code with the CLI.' },
    { title: 'Install UserTasks', body: 'Use the one-line installer, Docker Compose, Kubernetes or the air-gapped bundle.' },
    { title: 'Apply your config', body: 'Preview the changes with a dry run, then apply the config to your own instance.' },
  ],
  deploy: { label: 'Read the install guide', href: DEPLOY_HREF },
  talk: CTA.talk,
}

/** The sign-up form (components/site/try-signup-form.tsx), posting to the betaSignup server action. */
export const TRY_FORM = {
  heading: 'Create your sandbox workspace',
  signIn: 'Already have one?',
  signInLink: 'Sign in',
  labels: { fullName: 'Your name', company: 'Company', email: 'Work email', password: 'Password', companySize: 'Team size', useCase: 'What will you build?' },
  optional: 'optional',
  placeholders: { fullName: 'Alex Rivera', company: 'Acme Inc', email: 'alex@example.com', useCase: 'Approvals, onboarding, reporting' },
  companySizes: ['Just me', '2 to 10', '11 to 50', '51 to 200', 'More than 200'],
  sizeChoose: 'Choose one',
  emailHint: 'You become the workspace owner and can invite colleagues.',
  progress: { provisioning: 'Creating your workspace…', signingIn: 'Signing you in…' },
  infopathNote: 'After you sign up, your InfoPath form opens in the importer. The file stays in this browser: if it does not come across, choose it again.',
  submit: 'Create sandbox workspace',
  busy: 'Setting up your workspace…',
  done: 'Workspace ready. Opening it now…',
  footnote: 'Free. No credit card. For evaluation only: please do not add production or confidential data.',
  companyHint: 'Used to name your workspace. You can change it later.',
  useCaseHint: 'Helps us understand what you want to build. It does not limit your workspace.',
  errors: {
    generic: 'Something went wrong. Please try again.',
    tooMany: 'Too many sign-ups from this network. Please try again later.',
    exists: 'An account with this email already exists. Try signing in instead.',
  },
}

export const TRY_FAQS: Faq[] = [
  { question: 'Is Try UserTasks free?', answer: 'Yes. The sandbox is free and needs no credit card.' },
  { question: 'Will my workspace be deleted?', answer: 'No. Workspaces are never deleted automatically. It is still a sandbox, so keep production and confidential data out of it.' },
  { question: 'Is the sandbox a different product from self-hosted UserTasks?', answer: 'No. It runs the same code you deploy yourself. Paid extensions for self-hosted installs, such as Infrastructure and Processing, are not available in the sandbox.' },
  { question: 'Can I move what I build to my own servers?', answer: 'Yes. Export the workspace as config as code with the usertasks CLI and apply it to your own instance.' },
]

/** /check-email on the hosted site: the step between sign-up and the sandbox. */
export const CHECK_EMAIL_SANDBOX = {
  text: 'Your sandbox workspace is for evaluation. When you are ready, deploy UserTasks on your own infrastructure.',
  link: { label: 'Read the install guide', href: DEPLOY_HREF },
}
