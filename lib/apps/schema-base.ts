import { z } from 'zod'
import { promptPreviewSchema } from './prompt-preview'

/** Markdown output options of a rich text field (lib/forms/rich-text.ts RichTextMarkdownOptions). */
export const richTextMarkdownSchema = z.object({
  escape: z.boolean().optional(),
  underline: z.string().max(8).nullable().optional(),
  color: z.string().max(40).nullable().optional(),
}).strict()
export const richTextColorsSchema = z.array(z.object({ name: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/), hex: z.string().regex(/^#[0-9a-fA-F]{6}$/) }).strict()).max(12)

const shortText = (max: number) => z.string().trim().max(max)

/* Open modes (shared by app schema and app rules; split out to avoid an import cycle). */

/**
 * How a target opens: centred modal, slide-in panel (right / left), bottom
 * sheet, full-screen overlay, inline (expands under the button), navigation
 * in this tab, or a new tab. Panels stack (lib/apps/panels.ts).
 */
export const OPEN_MODES = ['modal', 'panel_right', 'panel_left', 'sheet', 'fullscreen', 'inline', 'navigate', 'tab'] as const
export type OpenModeKind = (typeof OPEN_MODES)[number]
export const openModeSchema = z.object({
  mode: z.enum(OPEN_MODES).default('modal'),
  /** Phase 1 width presets (still read); size presets / percentages below win when set. */
  width: z.enum(['sm', 'md', 'lg', 'full']).default('md'),
  motion: z.enum(['auto', 'slide', 'fade', 'scale', 'none']).default('auto'),
  /** S / M / L / XL / Full — or exact percentages of the window (modal: width × height; panels: width; sheets: height). */
  preset: z.enum(['s', 'm', 'l', 'xl', 'full']).nullable().optional(),
  width_pct: z.number().int().min(20).max(100).nullable().optional(),
  height_pct: z.number().int().min(20).max(100).nullable().optional(),
  /** People may resize it (handles, maximise); their size is remembered per target. */
  resizable: z.boolean().default(true),
  /** A custom header title (default: the form's / page's own title). */
  title: shortText(80).nullable().optional(),
}).strict()
export type OpenMode = Omit<z.output<typeof openModeSchema>, 'resizable'> & { resizable?: boolean }

/** A small dialog asking for values before an action runs (rule action "prompt"; a button's start_workflow prompt). */
export const PROMPT_FIELD_KINDS = ['text', 'textarea', 'number', 'date', 'datetime', 'select', 'toggle', 'multi_select', 'reference', 'list', 'address', 'color', 'icon', 'rich_text', 'file'] as const
/** The most fields one prompt asks for (group them with sections). */
export const MAX_PROMPT_FIELDS = 30
/** A file field's upload rules (a prompt's file field; a conversation reply box's attachments): the started workflow's Attachments input still applies its own on the server. */
export const promptFilesSchema = z.object({
  max_files: z.number().int().min(1).max(50).optional(),
  max_file_mb: z.number().int().min(1).max(500).optional(),
  types: z.array(z.enum(['documents', 'images', 'spreadsheets', 'pdf', 'any'])).max(5).optional(),
  custom_types: z.array(z.string().max(80)).max(20).optional(),
  camera: z.boolean().optional(),
}).strict()

export const promptFieldSchema = z.object({
  /** The value's name: {{prompt.<name>}} in a button's inputs; a rule's prompt stores it in the variable of this name. */
  name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/, 'Letters, numbers and _'),
  label: z.string().trim().max(80).min(1),
  kind: z.enum(PROMPT_FIELD_KINDS).default('text'),
  /** select / multi_select: the values; color: the swatches (#rrggbb); icon: the icons offered (default: every icon, searchable). */
  options: z.array(z.string().trim().max(80).min(1)).max(60).optional(),
  /** select / multi_select: what people see per value ({ hosts_no_bank: "Hosts without a bank account" }); the workflow still gets the value. */
  option_labels: z.record(z.string().trim().max(80).min(1), z.string().trim().max(120).min(1)).refine((r) => Object.keys(r).length <= 60, 'At most 60 labels').optional(),
  /** color: a custom #rrggbb besides the swatches. */
  allow_custom: z.boolean().optional(),
  required: z.boolean().optional(),
  /** text / textarea: the most characters (a live counter shows; Continue is blocked over it; the server checks it too). */
  max_length: z.number().int().min(1).max(20_000).optional(),
  /** text / textarea: show the counter before the limit is near (default: from 80% of max_length). */
  show_counter: z.boolean().optional(),
  /** Two fields side by side on wide dialogs: half (default full). */
  width: z.enum(['full', 'half']).optional(),
  /** A muted help line under the field. */
  help: z.string().trim().max(300).nullable().optional(),
  /**
   * file: upload to the workflow the button starts — to its Attachments input
   * named like this field (that input's types / size / count rules apply on
   * the server). The value is the uploaded file ids, comma-joined (pass it to
   * that input: {{prompt.<name>}}); the workflow can copy them on to any
   * storage connector. `default` may list existing file URLs (JSON list or
   * comma-joined): shown as removable thumbnails, the kept ones are
   * {{prompt.<name>_kept}} (a JSON list).
   */
  files: promptFilesSchema.nullable().optional(),
  /** icon: the set offered — lucide (default) or material (Material Symbols, by name: school, emoji_events …; the value is the bare name). */
  icon_set: z.enum(['lucide', 'material']).optional(),
  /**
   * Show this field only while other prompt fields hold ({ conditions: [{ column: "prompt.type", operator: "eq", value: "streak" }] };
   * "type" also works) — a hidden field isn't sent and, if required, doesn't block. disable_if: shown but read-only.
   */
  show_if: z.object({ match: z.enum(['all', 'any']).default('all'), conditions: z.array(z.object({ column: z.string().min(1).max(200), operator: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'ends_with', 'in', 'is_set', 'is_not_set']), value: z.string().max(400).optional() }).strict()).min(1).max(5) }).strict().nullable().optional(),
  disable_if: z.object({ match: z.enum(['all', 'any']).default('all'), conditions: z.array(z.object({ column: z.string().min(1).max(200), operator: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'ends_with', 'in', 'is_set', 'is_not_set']), value: z.string().max(400).optional() }).strict()).min(1).max(5) }).strict().nullable().optional(),
  /**
   * file: where the files end up. Default: the started workflow gets the file
   * ids. With a destination, the server sends each uploaded file to a
   * connector's upload reference (Firebase Storage Upload File, S3 Put
   * Object…) from the SAVED config and the value becomes the JSON list of the
   * resulting URLs (plus the kept ones) — the workflow needs no copy step.
   * reference_id: the upload reference; file_input: its input that takes
   * the file; inputs: its other inputs, templates over {{file.name}},
   * {{file.ext}}, {{file.mime}}, {{file.size}}, {{uuid}} (a fresh id per file),
   * {{index}} and the prompt's other values ({{prompt.x}}); url_path: where
   * the URL is in its response (e.g. downloadUrl).
   */
  destination: z.object({
    kind: z.literal('reference'),
    reference_id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
    file_input: z.string().regex(/^[A-Za-z0-9_.$-]{1,100}$/),
    inputs: z.record(z.string().regex(/^[A-Za-z0-9_.$-]{1,100}$/), z.string().max(400)).refine((r) => Object.keys(r).length <= 20, 'At most 20 inputs').optional(),
    url_path: z.string().regex(/^[A-Za-z0-9_.[\]-]{0,200}$/).optional(),
  }).strict().nullable().optional(),
  /** rich_text: the value sent — sanitised HTML (default) or Markdown; toolbar basic | full. max_length counts the text, not the markup. */
  output: z.enum(['html', 'markdown']).optional(),
  /** rich_text Markdown output for another renderer's dialect: escape (default true; false keeps first_name as typed), underline marker ("++"), colour markers ("{name}…{/}" → {teal}text{/}). */
  markdown: richTextMarkdownSchema.optional(),
  /** rich_text: a colour button with these named colours (stored as the name, never a style). */
  colors: richTextColorsSchema.optional(),
  /** rich_text: a table button (simple tables; Markdown output as pipe tables). */
  tables: z.boolean().optional(),
  toolbar: z.enum(['basic', 'full']).optional(),
  /** text / textarea / rich_text: chips that insert a token at the cursor ({ token: "{{className}}", label: "Class name" }). */
  tokens: z.array(z.object({ token: z.string().max(120).min(1), label: z.string().trim().max(60).min(1) }).strict()).max(40).optional(),
  /**
   * Token chips from an API reference (a READ, read with the page's access like a picker), following other prompt values:
   * reference_inputs text with {{prompt.x}} (e.g. events: "{{prompt.events}}"), the rows at results_path,
   * token_field (the token; wrapped in {{ }} unless it already is) and label_field (default the token).
   */
  tokens_reference: z.object({
    reference_id: z.string().max(64),
    reference_inputs: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/), z.string().max(400)).optional(),
    results_path: z.string().regex(/^[A-Za-z0-9_.[\]-]{0,200}$/).nullable().optional(),
    token_field: z.string().trim().max(80).min(1),
    label_field: z.string().trim().max(80).nullable().optional(),
    allow_viewers: z.boolean().optional(),
  }).strict().nullable().optional(),
  placeholder: z.string().trim().max(120).nullable().optional(),
  default: z.string().max(2000).nullable().optional(),
  /**
   * reference: a searchable picker whose options come from an API reference
   * (read with the page's access): its inputs ({{page.q}} = the typed search,
   * {{filter.x}}, {{var.x}}), the rows at results_path, each option's value
   * and label fields, and an optional description_field shown as a muted
   * second line. The value is the picked option's value (multiple: the
   * values comma-joined).
   */
  options_reference: z.object({
    reference_id: z.string().max(64),
    reference_inputs: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/), z.string().max(400)).optional(),
    results_path: z.string().regex(/^[A-Za-z0-9_.[\]-]{0,200}$/).nullable().optional(),
    /** "." when the rows are plain values (a list of strings): the item itself is the value (and the label). */
    value_field: z.string().trim().max(80).min(1),
    /** More lists to merge after results_path (e.g. row.commonTopics then row.hostTopics); duplicates dropped. */
    results_paths: z.array(z.string().regex(/^[A-Za-z0-9_.[\]-]{0,200}$/)).max(5).optional(),
    label_field: z.string().trim().max(80).nullable().optional(),
    /** A second, muted line per option (a dotted path, e.g. email): tells apart options with the same label; shown instead of the raw value. */
    description_field: z.string().trim().max(80).nullable().optional(),
    allow_viewers: z.boolean().optional(),
    /** Leave out options whose value / label is blank, or only spaces and punctuation (", " from an empty city and state). */
    exclude_blank: z.boolean().optional(),
    /** Leave out these values (exact, case-insensitive). */
    exclude: z.array(z.string().max(200)).max(50).optional(),
  }).strict().nullable().optional(),
  /** reference: pick several. */
  multiple: z.boolean().optional(),
  /** list: the columns of each row (text / number / date / toggle / select); the value is the rows as JSON ([{"tier": "48h", "refund": "100"}]). */
  columns: z.array(z.object({ name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/), label: z.string().trim().max(60).min(1), kind: z.enum(['text', 'number', 'date', 'toggle', 'select']).default('text'), options: z.array(z.string().trim().max(80).min(1)).max(30).optional() }).strict()).max(8).optional(),
  /** list: most rows (default 20). */
  max_rows: z.number().int().min(1).max(100).optional(),
  /**
   * address: suggestions from a map connector (Google Maps Platform / Azure
   * Maps: its tenant connector id), read on the server from this saved
   * field. The value ({{prompt.<name>}}) is the formatted address; the
   * picked address is {{prompt.<name>_address}} ({ formatted, line1, line2,
   * city, region, postcode, country, country_code, lat, lng, place_id }).
   */
  address: z.object({
    connector_id: z.string().uuid(),
    countries: z.array(z.string().regex(/^[A-Za-z]{2}$/)).max(15).optional(),
    allow_manual: z.boolean().optional(),
  }).strict().nullable().optional(),
}).strict()
export const promptSchema = z.object({
  title: z.string().trim().max(120).min(1),
  message: z.string().trim().max(400).nullable().optional(),
  submit_label: z.string().trim().max(40).nullable().optional(),
  fields: z.array(promptFieldSchema).min(1).max(MAX_PROMPT_FIELDS),
  /** Preview the email the action sends before sending it (lib/apps/prompt-preview.ts). */
  preview: promptPreviewSchema.nullable().optional(),
  /**
   * Group the fields: titled sections (layout "sections", one scrolling
   * dialog) or steps (layout "steps": Next / Back, each step checked before
   * the next). Each section names its fields; fields not named go in a last
   * untitled section. Unset: one list, as before.
   */
  sections: z.array(z.object({
    title: z.string().trim().max(80).min(1),
    description: z.string().trim().max(300).nullable().optional(),
    fields: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,39}$/)).min(1).max(MAX_PROMPT_FIELDS),
  }).strict()).max(10).optional(),
  layout: z.enum(['sections', 'steps']).optional(),
}).strict().superRefine((p, ctx) => {
  const names = new Set(p.fields.map((f) => f.name))
  for (const [i, sec] of (p.sections ?? []).entries()) for (const n of sec.fields) if (!names.has(n)) ctx.addIssue({ code: 'custom', path: ['sections', i, 'fields'], message: `"${n}" is not a field of this prompt` })
})
export type PromptConfig = z.output<typeof promptSchema>
