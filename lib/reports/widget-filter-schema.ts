import { z } from 'zod'

/**
 * The schemas of a report-sourced widget's filters ("All" / "Filtered by";
 * lib/reports/widget-filters.ts resolves them). Only zod here, so the app
 * widget schema (lib/apps/schema.ts) can use them without an import cycle.
 */

export const WIDGET_FILTER_OPERATORS = ['eq', 'neq', 'gt', 'lt', 'gte', 'lte', 'like', 'ilike', 'in', 'is_null', 'is_not_null'] as const
export type WidgetFilterOperator = (typeof WIDGET_FILTER_OPERATORS)[number]
export const MAX_WIDGET_CONDITIONS = 8

export const RELATIVE_DAYS = ['today', 'yesterday', 'tomorrow', 'this_week', 'last_week', 'this_month', 'last_month', 'this_quarter', 'last_quarter', 'this_year', 'last_year'] as const
export type RelativeDay = (typeof RELATIVE_DAYS)[number]

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date (YYYY-MM-DD)')
const scalar = z.union([z.string().max(500), z.number(), z.boolean(), z.null()])
const staticValue = z.union([scalar, z.array(z.union([z.string().max(200), z.number()])).max(50)])

export const widgetFilterValueSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('static'), value: staticValue.optional() }).strict(),
  z.object({ kind: z.literal('me'), attr: z.enum(['id', 'email', 'name', 'teams']).default('id') }).strict(),
  z.object({
    kind: z.literal('date'),
    /** A relative day or period; or `days_ago` (N days before today); or an absolute `date`. */
    relative: z.enum(RELATIVE_DAYS).optional(),
    days_ago: z.number().int().min(0).max(3660).optional(),
    date: isoDate.optional(),
  }).strict(),
  z.object({
    kind: z.literal('range'),
    /** A relative window, or `last_days` (the last N days, today included), or from–to (inclusive dates). */
    relative: z.enum(RELATIVE_DAYS).optional(),
    last_days: z.number().int().min(1).max(3660).optional(),
    from: isoDate.nullable().optional(),
    to: isoDate.nullable().optional(),
  }).strict(),
  z.object({ kind: z.literal('binding'), filter: z.string().min(1).max(40).describe('A page filter id, or var.x / param.x') }).strict(),
])
export type WidgetFilterValue = z.infer<typeof widgetFilterValueSchema>

export const widgetFilterConditionSchema = z.object({
  field: z.string().trim().min(1).max(200),
  operator: z.enum(WIDGET_FILTER_OPERATORS).default('eq'),
  value: widgetFilterValueSchema.default({ kind: 'static' }),
}).strict()
export type WidgetFilterCondition = z.infer<typeof widgetFilterConditionSchema>

export const widgetFilterSettingSchema = z.object({
  /** all: the report's saved filters unchanged; filtered: plus `conditions`. */
  mode: z.enum(['all', 'filtered']).default('all'),
  conditions: z.array(widgetFilterConditionSchema).max(MAX_WIDGET_CONDITIONS).default([]),
  /** The viewer may change the conditions on the widget (a filter popover); they still only narrow the report. */
  viewer_override: z.boolean().default(false),
}).strict()
export type WidgetFilterSetting = z.infer<typeof widgetFilterSettingSchema>

