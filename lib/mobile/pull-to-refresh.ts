/** Pull to refresh (components/layout/pull-to-refresh.tsx): how far the indicator travels for a finger's pull. */

/** Let go past this (in px of indicator travel) and the page refreshes. */
export const PULL_THRESHOLD = 72
/** The indicator never travels further than this. */
export const PULL_MAX = 120

/**
 * Resistance: the indicator follows the finger at about 0.8x at first and
 * eases off toward PULL_MAX, so a pull of ~115px reaches the threshold.
 */
export function pullDistance(fingerDy: number): number {
  if (!Number.isFinite(fingerDy) || fingerDy <= 0) return 0
  return Math.round(Math.min(PULL_MAX, PULL_MAX * 1.6 * (1 - Math.exp(-fingerDy / 2 / PULL_MAX))))
}
