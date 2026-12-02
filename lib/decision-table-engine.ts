export type DecisionFieldType = 'text' | 'number' | 'boolean' | 'date'

export interface DecisionTableField {
  id: string
  key: string
  label: string
  type: DecisionFieldType
}

export interface DecisionTableCondition {
  id: string
  inputKey: string
  operator: string
  /** The fixed comparison value (ignored when `valueInputKey` is set). */
  value: string
  /**
   * Compare with another input of this table instead of a fixed value:
   * `amount` less_than_or_equal input `budget`, `end_date` greater_than
   * input `start_date`. The right side is then that input's value for this
   * evaluation (typed like the left input). Absent / '' = the fixed value.
   */
  valueInputKey?: string
}

/** The condition's right-hand side for these inputs: another input's value, or the fixed value. */
export function decisionConditionRight(condition: Pick<DecisionTableCondition, 'value' | 'valueInputKey'>, inputs: Record<string, any>): any {
  const other = typeof condition.valueInputKey === 'string' ? condition.valueInputKey.trim() : ''
  return other ? inputs[other] : condition.value
}

export interface DecisionTableRule {
  id: string
  label: string
  enabled?: boolean
  conditions: DecisionTableCondition[]
  outputs: Record<string, any>
}

export interface DecisionMatchResult {
  matched: boolean
  rule: DecisionTableRule | null
  outputs: Record<string, any>
}

function parseByType(value: any, type: DecisionFieldType): any {
  if (value == null) return value
  if (type === 'number') {
    const num = Number(value)
    return Number.isFinite(num) ? num : null
  }
  if (type === 'boolean') {
    if (value === true || value === false) return value
    const normalized = String(value).trim().toLowerCase()
    if (['true', '1', 'yes'].includes(normalized)) return true
    if (['false', '0', 'no'].includes(normalized)) return false
    return null
  }
  if (type === 'date') {
    const parsed = new Date(value)
    return Number.isNaN(parsed.getTime()) ? null : parsed.getTime()
  }
  return String(value)
}

function tryParseNumber(value: any): number | null {
  if (value == null || String(value).trim() === '') return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

function tryParseDate(value: any): number | null {
  if (value == null || String(value).trim() === '') return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed.getTime()
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

function looksLikeIsoDate(value: any): boolean {
  return value instanceof Date || (typeof value === 'string' && ISO_DATE_RE.test(value.trim()))
}

function normalizeForComparison(left: any, right: any, type: DecisionFieldType) {
  if (type === 'number') {
    return { left: tryParseNumber(left), right: tryParseNumber(right) }
  }
  if (type === 'date') {
    return { left: tryParseDate(left), right: tryParseDate(right) }
  }

  // Be forgiving for comparison operators when the designer left the field as text
  // but entered numeric or date-like values.
  const numericLeft = tryParseNumber(left)
  const numericRight = tryParseNumber(right)
  if (numericLeft != null && numericRight != null) {
    return { left: numericLeft, right: numericRight }
  }

  // Only date-shaped text (YYYY-MM-DD…) compares as dates: the lenient Date
  // parser reads "Tier 1" and "Plan 1" both as 1 Jan 2001, which made them equal.
  const dateLeft = looksLikeIsoDate(left) ? tryParseDate(left) : null
  const dateRight = looksLikeIsoDate(right) ? tryParseDate(right) : null
  if (dateLeft != null && dateRight != null) {
    return { left: dateLeft, right: dateRight }
  }

  return {
    left: parseByType(left, type),
    right: parseByType(right, type),
  }
}

/** The operators evaluateDecisionCondition knows (anything else never matches). */
export const DECISION_OPERATORS = [
  'equals', 'not_equals', 'contains', 'not_contains', 'starts_with', 'ends_with',
  'greater_than', 'greater_than_or_equal', 'less_than', 'less_than_or_equal', 'is_empty', 'is_not_empty',
] as const
export type DecisionOperator = (typeof DECISION_OPERATORS)[number]

/** The workflow-condition / data-filter vocabularies and symbols, as decision-table operators. */
export const DECISION_OPERATOR_ALIASES: Readonly<Record<string, DecisionOperator>> = {
  eq: 'equals', '=': 'equals', '==': 'equals', '===': 'equals', equal: 'equals', is: 'equals',
  neq: 'not_equals', ne: 'not_equals', '!=': 'not_equals', '<>': 'not_equals', not_equal: 'not_equals',
  gt: 'greater_than', '>': 'greater_than', gte: 'greater_than_or_equal', ge: 'greater_than_or_equal', '>=': 'greater_than_or_equal',
  lt: 'less_than', '<': 'less_than', lte: 'less_than_or_equal', le: 'less_than_or_equal', '<=': 'less_than_or_equal',
  not_contains: 'not_contains', does_not_contain: 'not_contains', starts: 'starts_with', ends: 'ends_with',
  is_set: 'is_not_empty', not_empty: 'is_not_empty', is_not_set: 'is_empty', empty: 'is_empty',
}

/** A raw operator as the engine's (an alias mapped); null = unknown (it would never match). */
export function resolveDecisionOperator(raw: unknown): DecisionOperator | null {
  if ((DECISION_OPERATORS as readonly string[]).includes(raw as string)) return raw as DecisionOperator
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return Object.prototype.hasOwnProperty.call(DECISION_OPERATOR_ALIASES, key) ? DECISION_OPERATOR_ALIASES[key] : null
}

/**
 * Rules that could never match are refused (review F7): an operator the
 * engine doesn't know (aliases such as lte, <=, gt, eq are stored as the
 * real name), a condition on an input the table doesn't declare, or a
 * comparison with an undeclared input.
 */
export function decisionRuleProblems(rules: unknown[], inputs: unknown[]): string[] {
  const keys = new Set((Array.isArray(inputs) ? inputs : []).map((f) => String((f as { key?: unknown } | null)?.key ?? '')).filter(Boolean))
  const out: string[] = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- rules as sent
  rules.forEach((rule: any, i: number) => {
    const name = `rule ${rule?.label ? `"${rule.label}"` : i + 1}`
    for (const c of Array.isArray(rule?.conditions) ? rule.conditions : []) {
      const op = resolveDecisionOperator(c?.operator ?? 'equals')
      if (!op) out.push(`${name}: unknown operator "${String(c?.operator)}" — one of ${DECISION_OPERATORS.join(', ')}`)
      const key = String(c?.inputKey ?? '').trim()
      if (!key) out.push(`${name}: a condition has no inputKey`)
      else if (!keys.has(key)) out.push(`${name}: inputKey "${key}" is not an input of this table (inputs: ${[...keys].join(', ') || 'none'})`)
      const other = typeof c?.valueInputKey === 'string' ? c.valueInputKey.trim() : ''
      if (other && !keys.has(other)) out.push(`${name}: valueInputKey "${other}" is not an input of this table`)
    }
  })
  return out
}

export function evaluateDecisionCondition(
  condition: DecisionTableCondition,
  field: DecisionTableField | undefined,
  inputs: Record<string, any>,
): boolean {
  const rawLeft = inputs[condition.inputKey]
  const type = field?.type ?? 'text'
  const fromInput = typeof condition.valueInputKey === 'string' && condition.valueInputKey.trim() !== ''
  const rawRight = decisionConditionRight(condition, inputs)
  // Another input with no value never satisfies a comparison (it isn't "anything").
  if (fromInput && (rawRight == null || String(rawRight).trim() === '') && !['is_empty', 'is_not_empty', 'not_equals'].includes(condition.operator)) return false
  const parsed = normalizeForComparison(rawLeft, rawRight, type)
  const left = parsed.left
  const right = parsed.right
  const leftText = String(rawLeft ?? '').toLowerCase()
  const rightText = String(rawRight ?? '').toLowerCase()

  // Wildcard match — LLMs and hand-authored rules often use "*"
  // to mean "match any value for this input". Without this, a rule
  // like `category equals "*"` is compared as literal equality
  // against the real value and never matches, so the whole rule
  // fails. We only apply this to equals/not_equals so empty-string
  // equality (a valid check) keeps its meaning.
  const normalizedRight = String(condition.value ?? '').trim()
  if (!fromInput && normalizedRight === '*') {
    if (condition.operator === 'equals') return true
    if (condition.operator === 'not_equals') return false
  }

  switch (condition.operator) {
    case 'equals':
      return left === right
    case 'not_equals':
      return left !== right
    case 'contains':
      return leftText.includes(rightText)
    case 'not_contains':
      return !leftText.includes(rightText)
    case 'starts_with':
      return leftText.startsWith(rightText)
    case 'ends_with':
      return leftText.endsWith(rightText)
    case 'greater_than':
      return left != null && right != null && left > right
    case 'greater_than_or_equal':
      return left != null && right != null && left >= right
    case 'less_than':
      return left != null && right != null && left < right
    case 'less_than_or_equal':
      return left != null && right != null && left <= right
    case 'is_empty':
      return rawLeft == null || String(rawLeft).trim() === ''
    case 'is_not_empty':
      return !(rawLeft == null || String(rawLeft).trim() === '')
    default:
      return false
  }
}

export function evaluateDecisionTable(
  inputs: DecisionTableField[],
  rules: DecisionTableRule[],
  values: Record<string, any>,
): DecisionMatchResult {
  const inputMap = new Map(inputs.map((field) => [field.key, field]))

  // Rules are evaluated top to bottom; the first enabled rule whose
  // conditions all match wins. A rule with no conditions (or only blank rows
  // with no input chosen, as the editor adds them) is a catch-all: it always
  // matches, so place it last as the default.
  for (const rule of rules) {
    if (rule.enabled === false) continue
    const conditions = (Array.isArray(rule.conditions) ? rule.conditions : [])
      .filter((condition) => String(condition?.inputKey ?? '').trim() !== '')
    const matched = conditions.every((condition) =>
      evaluateDecisionCondition(condition, inputMap.get(condition.inputKey), values),
    )
    if (matched) {
      return {
        matched: true,
        rule,
        outputs: { ...(rule.outputs ?? {}) },
      }
    }
  }

  return {
    matched: false,
    rule: null,
    outputs: {},
  }
}
