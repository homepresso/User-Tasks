import { TryPage } from '@/components/site/try-page'
import { pageMetadata } from '@/lib/seo/site'
import { TRY_META } from '@/lib/site-copy/try'
import { safeReturnPath } from '@/lib/signup-link'

export const metadata = pageMetadata({ path: TRY_META.path, title: TRY_META.title, description: TRY_META.description })

/**
 * Try UserTasks: sign up for a sandbox workspace (the betaSignup server
 * action). `?email=` pre-fills the form; `?redirect=` (from the login page,
 * e.g. a CLI's OAuth authorize) is where the new user returns once signed in;
 * `?next=infopath` opens the InfoPath importer. /start 301s here with its query.
 */
export default async function Try({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { email, next, redirect } = await searchParams
  const value = typeof email === 'string' ? email.trim().slice(0, 254) : ''
  return <TryPage email={value} next={next === 'infopath' ? 'infopath' : null} redirect={safeReturnPath(redirect)} />
}
