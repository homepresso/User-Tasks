import type { ReactNode } from "react"
import type { Check } from "lucide-react"
import { DemoStage, type SceneId } from "@/components/marketing/demo/demo-stage"
import { Hero } from "@/components/site/hero"

/**
 * The product pages' hero: the site's one Hero (components/site/hero.tsx)
 * with a breadcrumb, headline, intro, two calls to action and the facts line,
 * then either a mini interactive demo (`scenes`) or any other visual.
 */
export function ProductHero({ crumb, title, intro, primary, secondary, scenes, demoLabel, visual, bullets }: {
  crumb: string
  /** Accepted for older callers; eyebrow labels are no longer rendered. */
  eyebrow: string
  /** Accepted for older callers; not rendered. */
  icon: typeof Check
  title: ReactNode
  intro: ReactNode
  primary: { href: string; label: string }
  secondary?: { href: string; label: string }
  scenes?: SceneId[]
  demoLabel?: string
  visual?: ReactNode
  bullets?: string[]
}) {
  const below = scenes
    ? <div className="s-glow"><DemoStage scenes={scenes} label={demoLabel ?? `${crumb}: an interactive replica`} heightClass="h-[420px] sm:h-[500px] lg:h-[540px]" /></div>
    : visual
  return (
    <Hero crumbs={[crumb]} heading={title} intro={intro} actions={secondary ? [primary, secondary] : [primary]} facts={bullets}>
      {below}
    </Hero>
  )
}
