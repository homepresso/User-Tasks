/**
 * How form controls mark a selected option (multi-select chips, survey
 * scales, picture choices). The fill is the theme's primary; the outline is
 * the primary as text (--theme-primary-text, AA on the form's card), so the
 * selected state reaches 3:1 against the background (WCAG 1.4.11) even when
 * the primary is a light fill such as the UserTasks amber. On dark primaries
 * the two are the same colour, so nothing changes there.
 * lib/forms/accessibility/contrast.ts (selectedStateFindings) checks the same
 * pair.
 */
export const SELECTED_OUTLINE = 'var(--theme-primary-text, var(--theme-primary))'

export const SELECTED_FILL_STYLE = {
  backgroundColor: 'var(--theme-primary)',
  borderColor: SELECTED_OUTLINE,
  color: 'var(--theme-on-primary)',
} as const
