/**
 * The phone tab bar (components/layout/mobile-nav.tsx MobileTabBar), as data.
 *
 * Layout: Home · Tasks · Forms · Apps · More. The four core phone jobs are
 * "see what needs me" (Home), "act on a task" (Tasks), "start a request or
 * fill in a form" (Forms) and "use the apps I was given" (Apps); everything
 * else (My team, Task tracker, Reports, settings) lives in the More menu
 * (the drawer), which is always the last tab.
 *
 * Each tab is shown only when the person can use it: Tasks needs
 * tasks.view_own, Forms forms.submit, and Apps at least one app they can
 * open (building apps is desktop work, so apps.manage alone doesn't earn a
 * tab). Reports never takes a tab: it stays in the More menu.
 */

export type MobileTabId = "home" | "tasks" | "forms" | "apps" | "more"

export interface MobileTab {
  id: MobileTabId
  label: string
  /** null for More: it opens the menu instead of navigating. */
  href: string | null
}

export interface MobileTabFacts {
  can: (permission: string) => boolean
  /** Apps the person can open (apps.mine: audience or editor). */
  appCount: number
}

const TABS: ReadonlyArray<MobileTab & { visible: (f: MobileTabFacts) => boolean }> = [
  { id: "home", label: "Home", href: "/home", visible: () => true },
  { id: "tasks", label: "Tasks", href: "/tasks", visible: (f) => f.can("tasks.view_own") },
  { id: "forms", label: "Forms", href: "/fill", visible: (f) => f.can("forms.submit") },
  { id: "apps", label: "Apps", href: "/apps", visible: (f) => f.appCount > 0 },
  { id: "more", label: "More", href: null, visible: () => true },
]

/** The tabs this person sees, in order (Home first, More last; at most five). */
export function mobileTabs(facts: MobileTabFacts): MobileTab[] {
  return TABS.filter((t) => t.visible(facts)).map(({ id, label, href }) => ({ id, label, href }))
}

/**
 * Which tab lights up for a path. My tasks, the Task tracker and My team
 * (and a task's page) are all Tasks; a form being filled in is Forms; an
 * app's pages are Apps. Anything else reached from the More menu lights More.
 */
export function activeMobileTab(pathname: string): MobileTabId {
  const under = (prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`)
  if (under("/home")) return "home"
  if (under("/tasks")) return "tasks"
  if (under("/fill") || under("/f") || under("/form") || under("/forms/results")) return "forms"
  if (under("/apps")) return "apps"
  return "more"
}
