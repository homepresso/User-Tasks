import type { ReactNode } from "react"

/**
 * The page heading of a signed-out page: an Inter title in the website's
 * heading style (tight tracking, near-black) and a muted line.
 */
export function AuthHeading({ title, description }: { title: ReactNode; description?: ReactNode }) {
  return (
    <div className="mb-8">
      <h1 className="font-sans text-[1.75rem] font-semibold leading-tight tracking-[-0.025em] text-fg">{title}</h1>
      {description != null && <p className="mt-2 text-sm leading-relaxed text-fg-muted">{description}</p>}
    </div>
  )
}
