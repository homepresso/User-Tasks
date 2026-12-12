/**
 * Public project links used by the marketing site and docs.
 *
 * The public source repository. NEXT_PUBLIC_REPOSITORY_URL (baked in at build
 * time) can point a fork's site at its own repository.
 */
export const REPOSITORY_URL = 'https://github.com/homepresso/User-Tasks'

/** The repository to link to: a valid NEXT_PUBLIC_REPOSITORY_URL override, otherwise REPOSITORY_URL. */
export function repositoryUrl(): string {
  const value = process.env.NEXT_PUBLIC_REPOSITORY_URL?.trim()
  if (!value) return REPOSITORY_URL
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return REPOSITORY_URL
    return url.toString().replace(/\/+$/, '')
  } catch {
    return REPOSITORY_URL
  }
}

/** `text` with the default repository URL swapped for repositoryUrl() (copy is written against REPOSITORY_URL; a fork's override still applies). */
export function withRepositoryUrl(text: string): string {
  const repo = repositoryUrl()
  return repo === REPOSITORY_URL ? text : text.split(REPOSITORY_URL).join(repo)
}

/** Shown where a repository call to action would otherwise sit. */
export const SOURCE_RELEASE_NOTE = 'Open source (Apache-2.0) — source release coming at launch'

export const CLI_PACKAGE = '@user-tasks/cli'
export const SDK_PACKAGE = '@user-tasks/sdk'
