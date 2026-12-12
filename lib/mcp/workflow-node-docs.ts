import { FIELD_TYPE_ALIASES, TASK_FIELD_TYPES } from '@/lib/task-field-schema'

/**
 * Parts of the workflows_create / workflows_update tool description that
 * are kept beside the code they describe (and tested against it):
 *  - every User Task field type (lib/task-field-schema.ts) with its value
 *    and settings,
 *  - the node-level keys the engine reads besides `config`
 *    (lib/workflow-engine.ts WorkflowNode: onError, executionMode).
 */

const ALIASES = Object.entries(FIELD_TYPE_ALIASES)
  .reduce<Record<string, string[]>>((acc, [alias, real]) => { (acc[real] ??= []).push(alias); return acc }, {})

export const USER_TASK_FIELD_TYPES_DOC = `FIELD TYPES (fields[].type; every type: key, label, required, help_text, read_only, default, placeholder, visible_when { field, operator: "equals"|"not_equals"|"is_set"|"is_not_set"|"contains", value }): ${TASK_FIELD_TYPES.join('|')}.
  · text, textarea (long text): string; min_length / max_length, pattern + pattern_message.
  · rich_text: formatted text stored as sanitised HTML (allowed: p, br, strong/b, em/i, u, s, ul, ol, li, h3, h4, blockquote, code, a[href] https/mailto; anything else unwrapped, scripts removed; plain text sent by an API / workflow becomes one paragraph per line). Settings: rich_text: { max_length: characters of TEXT, not markup (default 20000, at most 100000), toolbar: "basic" (default: bold, italic, underline, lists, link, clear) | "full" (adds strikethrough, headings, quote, code) }. The server also stores the plain-text copy as <key>_text → {{task_data.<key>_text}} (use it in conditions, emails, CSV and AI prompts; no other field may use the key <key>_text). field_values prefill accepts HTML or plain text.
  · text_list: array of strings (blank items dropped; required = at least one item). Settings: text_list: { style: "bulleted"|"numbered"|"plain", min_items, max_items (default 50, at most 500), item_max_length (default 500, at most 5000) }.
  · email, phone, url: string checked for the format; url can show link text when read-only: url_config: { text_field: "<key of a text field>", link_text: "Open", new_tab: true }.
  · address (Address autocomplete): the formatted address (text); address: { connector_id: "<Google Maps Platform / Azure Maps tenant connector id>", countries: ["US"], allow_manual: true (default; false = must pick a suggestion), output: "formatted" (default)|"structured" (the value is then the address object), fill: { line1|line2|city|region|postcode|country|country_code|lat|lng|place_id: "<other field key>" }, public_lookup: false (true = suggestions on public form links) } → the picked address as {{task_data.<key>_address}} ({ formatted, line1, line2, city, region, postcode, country, country_code, lat, lng, place_id, provider }; null for a typed address).
  · number, currency: number; min / max; currency: "USD" (ISO 4217 code, default USD).
  · date: "YYYY-MM-DD" (min_date / max_date); datetime: ISO 8601 (UTC).
  · boolean: true/false (required = must be ticked).
  · choice: string; options: ["A","B"] (or options_source: { table_id, column } to read them from a data table column when the task is created), option_labels: { <value>: "Label" }, display: "dropdown" (default)|"radio".
  · multi_choice: array of strings; options, min / max selections, display: "checkboxes"|"listbox" (default: pills).
  · user: a user id; user_config: { multiple: true, allow_teams: true, max: 20 } makes it an array of { kind: "user"|"team", id, name }.
  · lookup (autocomplete): lookup: { source: "table", table_id, search_columns, display_columns, value_column, filters, sort } or { source: "reference", integration_id, reference_id, … } → the value, the picked item as {{task_data.<key>_item}} (see /docs/tasks/forms#autocomplete-lookup-fields).
  · attachments: array of file objects (attachments: counts, sizes, types) → {{task_data.<key>_count}}; image: one file object (image: { max_mb, types, default_file }); signature: a signature object.
  · list (repeating rows: list config), repeating_section (repeated group of controls), data_table (rows from a table / reference), custom (a workspace form control), label (display text from an expression: label_config), survey controls rating|nps|likert|matrix|slider|csat|ranking|image_choice|yes_no_maybe (survey config) — easier to build with forms_create / the form designer (see /docs/tasks/forms).
  · display only (no value): heading, divider, button, display_image.
  Common names are accepted and stored as the real type with a warning: ${Object.entries(ALIASES).map(([real, names]) => `${names.join('/')} → ${real}`).join('; ')}. Unknown types are refused.`

export const NODE_LEVEL_OPTIONS_DOC = `NODE-LEVEL OPTIONS (beside id / type / label / position / config on any step node, not inside config; not on trigger nodes):
- onError: "stop" (default) | "continue". stop: the step's failure fails the run and Workflow Error triggers fire. continue: the error is logged as a warning, {{has_error}} = true, {{last_error}} (message), {{last_error_node}} (label), {{last_error_node_id}}, {{last_error_node_type}} are set, and the run follows the step's outgoing edges — branch on {{has_error}} with a condition to compensate or notify. Never continued past: the run's step limit, a cancelled run, an expired extension licence. Example: {"id":"fetch","type":"call_reference","label":"Fetch order","onError":"continue","config":{…}}.
- executionMode: "sync" (default: the next step runs after this one completes) | "async" (fire and forget: the run goes on at once and later steps can't use this step's outputs; the run still waits for it before it ends or pauses; call_sub_workflow starts the sub-run without waiting). Not on condition, switch_case, end_workflow or placeholder.
- Retries and time limits are step settings inside config where a step supports them (e.g. custom_activity: retry_attempts 0-5 (default 2), timeout_ms; run_agent: max_iterations, timeout_ms), not node-level keys; failed runs are retried with runs action resume.`
