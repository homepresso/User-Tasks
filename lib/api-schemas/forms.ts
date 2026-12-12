import { z } from 'zod'
import { defineEndpoint } from './registry'
import { deletedResponse, idParams, itemResponse, listResponse, looseObject, paginationQuery } from './common'

const FIELDS_NOTE = 'fields is the User Task field list (key, label, type, required, options, bounds, ...; any field takes text_style? { label?, value? } (font styling of the label and of the value — for a List column: the header and the cells — each { size? xs|sm|base|lg|xl|2xl|<8-48>px, font? sans|serif|mono|calibri|segoe_ui|arial|verdana|tahoma|times_new_roman|georgia|courier_new or google:<Family> (any Google Fonts family, e.g. google:Lato — served from this site, never from Google), color? danger|warning|success|info|accent|neutral|muted|#rrggbb (kept readable in light and dark mode), bold?, italic?, underline? }; whitelisted values only); type image = one picture the person provides: image { max_mb? (default 10, max 20), camera?, types? [png|jpeg|webp|gif], default_file? { name, url } }, its value ONE file object (uploaded like an attachment; EXIF / GPS stripped); type signature = an electronic signature (not a cryptographic digital signature): signature { mode? draw|type|both, statement?, capture_audit?, resign_on_change? }, its value { file (PNG), method, typed_name?, signed_at, user_id?, user_name?, ip?, user_agent? } with the person, time and audit details set by the server; type display_image = a static picture, no value: display_image { src (https or an uploaded form image), alt (required), width? sm|md|lg|full, align? left|center|right }; type rich_text = formatted text: rich_text { max_length? (characters, default 20000), toolbar? basic|full }, its value sanitised HTML (p, br, strong, em, u, s, ul, ol, li, h3, h4, blockquote, code, a href https/mailto) with the plain text stored as <key>_text; type text_list = a list of text items: text_list { style? bulleted|numbered|plain, min_items?, max_items? (default 50), item_max_length? (default 500) }, its value an array of strings; type url takes url_config { text_field?, link_text?, new_tab? } (link text for read-only views; the value stays the http(s) / mailto URL); type user takes user_config { multiple?, allow_teams?, max? } — the value stays one user id unless multiple / allow_teams is set, then an array of { kind: user|team, id, name } (ids checked against the workspace, names set by the server); multi_choice display? checkboxes|listbox; type repeating_section = InfoPath\'s repeating section: a group of ANY controls (every type but data_table and custom; nested list / repeating_section up to 3 levels; a signature inside signs per item — the signature of each item is uploaded under the inner key, re-read and stamped by the server like a field) repeated per item, each item a card with Add / Remove / Move / Collapse — repeating_section { fields [field definitions; inner keys are unique over the whole form], layout? { rows [{ columns 1-4, cells [{ field_key: <inner key>, span }] }], sections?, rules? [form rules run in each item: {{item.<key>}} / {{row.<key>}} = this item, {{parent.<key>}} = the item holding a nested section, {{form.<key>}} = the form] }, add_label?, item_title? ({{index}} 1-based, {{item.<key>}}), min_items?, max_items? (default 50, max 200), start_items?, allow_remove? (default true), allow_reorder? (default true), collapsible? (default true), confirm_remove?, totals? [{ field, fn sum|avg|count, label? }], key_field? (an inner key identifying an item: items the form opened with keep the stored value of each control an item rule makes read only) }; its value is an array of item objects keyed by the inner keys (the List shape: loop over it), with <key>_count and <key>_total_<field> / <key>_avg_<field> / <key>_count_<field> stored beside it; item errors come back at paths like expenses[1].amount; a bound dropdown inside an item may filter on {{item.<key>}} (a cascade within the item); the List rule actions (add_list_row, new_row, set_row_values, update_list_row, remove_list_row, clear_list, commit_row) and data / API outputs (to: <key>, columns) accept it as their List. type list = repeating rows kept in the submission: list { columns [{ key, label, type text|textarea|number|currency|date|choice|boolean|email|calculated|signature|list, required?, options?, min?, max?, formula?, signature? (type signature: an electronic signature per row — { mode? draw|type|both, statement?, capture_audit? }; the cell holds the Signature value { file (PNG), method, typed_name?, signed_at, user_id?, user_name?, ip?, user_agent? }; its PNG is uploaded with field_key "<list>.<column>" (nested: "<list>.<child>.<column>"), re-read from the upload records and stamped by the server; cannot be the key_column), validations? [{ if: { match, conditions [{ column: row.<column>|parent.<column>|form.<field>|user.roles, operator, value }] }, message }] (an error on the cell while the condition holds, checked on the server too), list? (type list: a nested List { columns, totals?, min_rows?, max_rows?, row_validations? } — up to 3 levels; its rows sit in each row: [{ customer, lines: [{ sku, qty }] }]; list steps take child: <column> and parent_row: current|selected|<n>) }], min_rows?, max_rows?, row_validations? [{ if, message, column? }] (a row-level error), row_styles? [{ if, style { tone? success|warning|danger|info|neutral|accent, background?, text?, bold?, italic?, underline?, strike?, border?, icon?, size? (xs…2xl | <n>px), font? (a curated font key or google:<Family>), color? (theme token | #hex) }, column? }] (conditional styling of the row or one cell while if holds; any level; presentation only), cell_rules? [{ if (same subjects as validations), column, hide?: true, read_only?: true }] (per row: while if holds for a row, that row\'s cell of column is hidden (an empty cell, the header stays; not required or checked) and / or read only (not required; the server keeps the value the cell had when the form opened — rows matched by key_column, else by position while the row count is unchanged); any level, up to 20), entry_mode? inline (absent = the list view, filled by rules), totals? [{ column, fn sum|avg|count }], display? auto|table|cards, row_editing? inline|popout|both (default both: cells in place plus Open row / Add in form opening the row as a form in a dialog, one column below 768px, two from 768px), row_form? { title? ("Expense: {{row.description}}"), layout? [{ column } | { section }], hide_view_icon? (read-only Lists otherwise show View row, the row read-only with formatted values) } }, its value an array of row objects; rows are added by the rule action add_list_row { list_field, values { <column>: "{{<input>}}" }, require?, clear_fields? }, with remove_list_row { list_field, row? } and clear_list { list_field }); layout is the optional grid ({ rows: [{ columns, cells: [{ field_key, span }] }] }), or steps / tabs ({ mode: "steps" | "tabs", pages: [{ id, title, description?, icon?, visible_when?, load?, preload?, rows }], page_settings?: { indicator, next_label, back_label, allow_skip, review, review_title, resume }, rows: [] }; each field on one page; values stay flat); layout.rules is the optional list of form rules [{ id, name?, disabled?, event (always, form_load, value_change, focus, blur, button_click, row_click, row_select, row_deselect, row_double_click, cell_edit, row_add, row_delete, item_select, page_change, before_submit, after_submit, flag_change, message_answered, section_change, label_change, part_loaded), target?, if?: { match: all | any, conditions: [{ column, operator, value? } | group] }, then: [actions] }] (When → If → Then; server actions run from the saved form — call_reference { reference_id, inputs, wait?, timeout_ms?, rows_path?, filter?, sort?, limit?, outputs?, on_success?, on_failure? } and the data table steps table_read / table_list / table_create / table_update / table_delete { table_id, row_id?, filter?, sort?, limit?, column_values?, outputs [{ path, to, as?: options, mode?, columns?, value_path?, label_path? }], open_access?, on_success?, on_failure? }; list steps add_list_row, edit_list_row, cancel_list_edit, update_list_row, remove_list_row, clear_list (list columns may be type lookup or read_only — read-only when editing; list.selectable single | multiple, row "selected", confirm_text, empty_text); editable table steps on a List or an editable Data table new_row, set_row_values, commit_row { commit_mode? stage | save_now, on_failure? }, discard_row, revert_row, delete_row, refresh_table, open_row_form (opens a row in its pop-out form; row current | selected | new | first | last | <n>; child?, parent_row?) (field: <key>; row current | selected | <n>; list / data_table on_submit_pending block | exclude | commit, row_commit_controls; events row_created, row_values_changed, row_committed, row_commit_failed, cell_change); event list_row_button for a List’s row buttons ({{row.*}}); a message action has style banner | inline, tone, title, duration and seconds; show_hide targets may be "column:<list>.<column>" (hides a whole List column — header and cells — or, for a repeating section key, that inner control in every item; not required while hidden, values kept); set_style (event always only) { targets: ["field:<key>" | "section:<key>"], style: { tone?, background?, text?, bold?, italic?, underline?, strike?, border?, icon?, size? (xs…2xl | <n>px), font? (a curated font key or google:<Family>), color? (theme token | #hex) } } styles its targets with theme tones while the condition holds (presentation only); a prompt action asks a question — prompt: { id, display banner | dialog, preset, buttons [{ value, label, style, then, continue }], escape } — and each answer runs its own actions); layout.sections is the optional list of sections [{ key, title, description?, optional?, collapsible?, collapsed?, style?: bordered | plain, add_label?, visible_when?, load?, preload? }] and a row joins one with rows[].section = <key> (targets section:<key>; the fields of an optional section are kept only when <key>_included is true, which the submission records); layout.choice_groups is the optional list of choice groups [{ key, label, sections: [2-6 section keys on one page], default?, display? radio | tabs | dropdown }] — one alternative section shows at a time, the chosen section key is submitted as <key> (refused unless it is one of the sections; rules read {{form.<key>}}) and the fields of the other alternatives are not required and stored empty; rule conditions may test user.roles / user.teams (role / team names and ids; contains = has, neq = has not; judged on the server with its own view of the person); the load of a page or section is when it loads in the browser — eager (default, on form open), visible (when first shown) or rule (when a load_part rule action runs; targets section:<key> / page:<id>) — with preload: true to warm a lazy part once the form is idle (presentation only: values, defaults and validation are unchanged); layout.params is the optional list of form parameters [{ name, label?, type (text, number, boolean, date, text_list), default?, required?, source (url | context), query_name?, allowed?, pattern?, min?, max?, include? }] and layout.variables the form variables [{ name, label?, type (text, number, boolean, date, text_list, object), initial? { kind: constant | param | expression, value }, include? }] — {{param.<name>}} / {{var.<name>}} in rules, defaults, Data table base filters, lookup filters and API mappings; layout.submitted_page is the optional Submitted page shown after a submission { enabled, icon (check_circle, party, mail_sent, calendar_check, thumbs_up, clipboard_check, badge_check, send, heart, star, trophy, rocket, upload, none), icon_url?, icon_alt?, icon_color? (success | primary | #hex), heading?, subheading?, summary_fields? [field keys], note?, submit_another { enabled, label? }, close { enabled, label? } } (placeholders as in button texts; a button redirect, close or own success screen wins; not used for task forms); layout.form_actions turns off the icons in the top-right corner of a form where a person fills it in — { favorite?: false, draft?: false } (absent = both on: the favourite heart and the Save draft icon); layout.animation is the form’s animation style — { style?: none | expressive, confetti?: true } (absent = subtle, the default: short fades and rises; expressive moves more and, with confetti: true, adds a light confetti burst to a success-tone Submitted page; reduced motion is always respected); layout.data_binding binds the form to a core data source — { kind: table | reference, source_id (the Data table / API reference id), integration_id? (reference), label?, fields { <field key>: <source field key> (table: column key; reference: response path such as data.email) }, record_param? (table: a declared URL parameter holding the row id to load / update), inputs? (reference: input name → template, e.g. {{param.customer_id}}), save? (table: write the row on submit — updated when record_param names one, else added; with the submitter\'s own data rights) } — and generates the load / save rules (ids data_binding_*: a Form loads Read a row / Call an API reference filling the bound fields, Before submit Update / Create a row); API references are read only; a form with layout.data_target (an extension\'s records, e.g. a SharePoint list; its field mapping lives in data_target.config and is changed through that extension) has no data_binding; POST /forms/{id}/data-source lists a source\'s fields; theme is { source: "workspace" } (default), { source: "custom", overrides } or { source: "saved", theme_id }.'
const VERSION_NOTE = 'A change to fields, layout or theme bumps version and stores an immutable snapshot (published workflow versions pin the version they were published with; drafts follow the latest). Name, description and tag edits do not. PATCH publishes directly (as before); to stage changes first, save them to the draft (PUT /forms/{id}/draft) and publish it (POST /forms/{id}/publish).'
const DRAFT_NOTE = 'Form drafts: a form has a published version (what everyone sees: form pages, start forms, the Forms menu, public links, task forms, workflow drafts and test runs, GET /forms/{id}) and at most one working draft, shared by every editor (forms.edit). The draft records who saved it last and when, and the version it started from (base_version). Publishing makes it a new version (same validation as a save; blocked with the problems) and clears it; discarding throws it away. People and teams it is shared with may preview it (/forms/{id}/draft-preview, read only, nothing submitted) until it is published or discarded. Before the drafts migration is applied the draft endpoints answer 409 and PUT /forms/{id}/draft publishes directly (mode: live).'
const BUTTONS_NOTE = 'The button bar: [{ id, label, kind (submit, cancel, draft, outcome, delete, link — delete: forms bound to an external record whose provider can delete it; confirms, then deletes the record; link: only opens its redirect, no submission), style (primary, secondary, outline, danger), outcome? (outcome buttons: the task outcome), hidden? (not shown in the bar), icon? (a button icon name: chevron-right, save, send, check, pencil, x …), icon_after?, size? (sm | md | lg), color? (#rrggbb: its own fill, or border and text for secondary / outline), visible_when? { field, operator, value? } (shown only while it holds), actions? [{ type: save_target | message | success_screen | start_workflow | task_action | redirect | close (save_target, forms bound to a record whose binding has writes: rules: write the record, always first — operation? create | update, conflict? refuse | overwrite, values? { <source field>: "<template, e.g. {{user.email}}>" }, options? { <provider option>: bool }), text?, title?, screen_button?, url? (an app page, an allowed address, {{target.return_url}} = back to where the bound record lives, or {{target.url.<name>}} = a page the system holding the record names, e.g. edit), workflow_id?, inputs? { <workflow input>: "{{field}}" }, task_action? (act on an open workflow task after the submission, as the submitter: { operation: complete | claim | reassign, target: { by: record, workflow_id, step?, variable, value: "{{ticket_id}}" } | { by: task_id, task_id }, outcome?, comment?, values? { <task field>: "{{field}}" }, assign_to?, if_none? message | ignore | fail }) }] }]; null = Submit and Cancel. A start_workflow action needs workflows.activate to add.'
const HEADER_NOTE = 'Header: { enabled, image (default = the UserTasks mark, workspace_logo, upload, none), image_url? (an uploaded header image), title?, subtitle? ({{field}} placeholders), align? (left, center), banner? (the mini theme banner colour) }.'
const AVAILABLE_NOTE = 'Available forms: list the form in the sidebar Forms menu of people given explicit access to it (a grant for them, a team they belong to or a role they hold) who can submit forms. A setting: no new version (default false).'
const SYSTEM_NAME_NOTE = 'Friendly link name: /form/<system_name> on the workspace address (https://<subdomain>.<base domain>/form/<system_name>). Lowercase a-z, 0-9 and hyphens, 3-60 characters, no leading, trailing or double hyphen; unique in the workspace (409 when taken). A setting: no new version. Renaming keeps the old name as a redirect.'
const systemNameField = z.string().min(3).max(60).regex(/^[a-z0-9-]+$/)
const USAGE_NOTE = 'Usages are the workflow steps (and start forms) linking the form: draft links follow the latest version, active published versions are pinned.'

export const formCreateBody = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).nullable().optional().describe('Tags (lower-cased, de-duplicated)'),
  fields: z.array(looseObject).max(200).describe('Field definitions (at least one)'),
  layout: looseObject.nullable().optional().describe('Grid layout; omitted or null = one full-width row per field'),
  theme: looseObject.nullable().optional().describe('Theme reference (default { source: "workspace" })'),
  buttons: z.array(looseObject).max(8).nullable().optional().describe(BUTTONS_NOTE),
  header: looseObject.nullable().optional().describe(HEADER_NOTE),
  submission_retention_days: z.number().int().min(1).max(3650).nullable().optional().describe('Delete submissions older than this many days (null = keep)'),
  available_in_menu: z.boolean().nullable().optional().describe(AVAILABLE_NOTE),
  system_name: systemNameField.nullable().optional().describe(`${SYSTEM_NAME_NOTE} Omitted = suggested from the name ("Employee onboarding" → employee-onboarding, then -2, -3, …).`),
})

export const formUpdateBody = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  tags: z.array(z.string().max(40)).max(20).nullable().optional(),
  fields: z.array(looseObject).max(200).optional().describe('New field list (a content change: new version)'),
  layout: looseObject.nullable().optional().describe('New grid layout; null = classic one-field-per-row'),
  theme: looseObject.nullable().optional().describe('New theme reference'),
  buttons: z.array(looseObject).max(8).nullable().optional().describe(`New buttons (a content change). ${BUTTONS_NOTE}`),
  header: looseObject.nullable().optional().describe(`New header (a content change); null = none. ${HEADER_NOTE}`),
  submission_retention_days: z.number().int().min(1).max(3650).nullable().optional().describe('Delete submissions older than this many days (null = keep)'),
  available_in_menu: z.boolean().nullable().optional().describe(AVAILABLE_NOTE),
  system_name: systemNameField.optional().describe(SYSTEM_NAME_NOTE),
})

export const formDuplicateBody = z.object({
  name: z.string().max(120).nullable().optional().describe('Name of the copy (default "<name> (copy)")'),
})

export const formThemeCreateBody = z.object({
  name: z.string().min(1).max(120),
  description: z.string().max(2000).nullable().optional(),
  overrides: looseObject.describe('Mini-theme overrides: colors { light, dark: { accent, background, text, page, page_to, input, border, button } }, radius, font, heading_font, button_shape (square | rounded | pill), shadow (none | subtle | medium | strong), field_style (outlined | filled | underline), appearance (workspace | system | light | dark), density, label_position, button_placement, button_sticky, form_width (narrow | normal | wide | full | custom), form_width_pct (40-100, custom only), header'),
})

export const formThemeUpdateBody = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().max(2000).nullable().optional(),
  overrides: looseObject.optional(),
})

const formVersionParams = z.object({
  id: z.string().describe('Form id'),
  version: z.coerce.number().int().min(1).describe('Version number'),
})

const tags = ['Forms']
const themeTags = ['Form themes']

export const listFormsEndpoint = defineEndpoint({
  method: 'GET', path: '/forms', operationId: 'listForms', tags,
  summary: 'List reusable task forms (with field and usage counts)', permission: 'forms.view',
  query: paginationQuery.extend({
    search: z.string().optional().describe('Name or description contains'),
    tag: z.string().optional().describe('Only forms with this tag'),
  }),
  response: listResponse('forms'), listKey: 'forms',
  cli: { resource: 'forms', verb: 'list' },
})

export const createFormEndpoint = defineEndpoint({
  method: 'POST', path: '/forms', operationId: 'createForm', tags,
  summary: 'Create a reusable task form (version 1)', description: FIELDS_NOTE,
  permission: 'forms.edit', body: formCreateBody, successStatus: 201,
  response: itemResponse('form'),
  cli: { resource: 'forms', verb: 'create' },
})

export const getFormEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/{id}', operationId: 'getForm', tags,
  summary: 'Get a form with its fields, layout, theme and usages', description: `${USAGE_NOTE} The content is the published version; with version=draft (forms.edit) the working draft's content instead, when there is one (content says which). Editors also get draft: who last saved the draft and when, or null. ${DRAFT_NOTE}`,
  permission: 'forms.view', params: idParams,
  query: z.object({ version: z.enum(['published', 'draft']).optional().describe('published (default) or draft (forms.edit): the working draft\'s content') }),
  response: itemResponse('form'),
  cli: { resource: 'forms', verb: 'get', positional: ['id'], flags: { version: 'content-version' } },
})

export const updateFormEndpoint = defineEndpoint({
  method: 'PATCH', path: '/forms/{id}', operationId: 'updateForm', tags,
  summary: 'Update a form', description: `${VERSION_NOTE} ${FIELDS_NOTE}`,
  permission: 'forms.edit', params: idParams, body: formUpdateBody,
  response: itemResponse('form'),
  roundTrip: { unwrap: 'form' },
  cli: { resource: 'forms', verb: 'update', positional: ['id'] },
})

// ─── Layout / design edits in small steps (POST /forms/{id}/patch; MCP forms_patch) ───

const patchObj = z.record(z.string(), z.any())
const sectionProps = {
  description: z.string().max(500).nullable().optional().describe('Text under the title (null clears it)'),
  style: z.enum(['bordered', 'plain']).optional().describe('bordered (a card, default) or plain'),
  collapsible: z.boolean().optional().describe('A header button collapses / expands it'),
  collapsed: z.boolean().optional().describe('Starts collapsed (collapsible sections)'),
  optional: z.boolean().optional().describe('People choose to fill it in ("Add …")'),
}

export const formPatchOp = z.discriminatedUnion('op', [
  z.object({ op: z.literal('move_field'), key: z.string().describe('Field key'), before: z.string().optional().describe('Put it just before this field (same row when there is room)'), after: z.string().optional().describe('Put it just after this field'), new_row: z.boolean().optional().describe('With before / after: on its own row above / below that field\'s row'), section: z.string().optional().describe('Put it at the end of this section (key)'), page: z.string().optional().describe('Steps / tabs forms: move it to this page (id)') }).strict(),
  z.object({ op: z.literal('set_columns'), columns: z.number().int().min(1).max(4).describe('1-4'), key: z.string().optional().describe('The row this field is in'), section: z.string().optional().describe('Every row of this section (its fields re-flow left to right)') }).strict(),
  z.object({ op: z.literal('set_span'), key: z.string().describe('Field key'), span: z.number().int().min(1).max(4).describe('Columns the field spans in its row') }).strict(),
  z.object({ op: z.literal('update_field'), key: z.string().describe('Field key'), set: patchObj.optional().describe('Properties to set (label, placeholder, help_text, required, options, appearance props …; objects merge). Not key or type'), unset: z.array(z.string()).max(50).optional().describe('Properties to remove (dot paths)') }).strict(),
  z.object({ op: z.literal('add_section'), key: z.string().optional().describe('Section key (default from the title)'), title: z.string().min(1).max(120).describe('Section title'), field_keys: z.array(z.string()).min(1).max(200).describe('Fields to group (in this order), placed where the first one is'), columns: z.number().int().min(1).max(4).optional().describe('Columns inside the section (default 1)'), ...sectionProps }).strict(),
  z.object({ op: z.literal('update_section'), key: z.string().describe('Section key'), title: z.string().min(1).max(120).optional().describe('New title'), ...sectionProps }).strict(),
  z.object({ op: z.literal('remove_section'), key: z.string().describe('Section key (its fields stay)') }).strict(),
  z.object({ op: z.literal('update_page'), id: z.string().describe('Page id (steps / tabs forms)'), title: z.string().max(80).optional().describe('New title'), description: z.string().max(300).nullable().optional().describe('Description (null clears it)'), icon: z.string().nullable().optional().describe('Icon name (null clears it)') }).strict(),
  z.object({ op: z.literal('theme'), set: patchObj.optional().describe('Theme overrides to set, merged into the current ones: colors { light / dark { accent, background, text, page, page_to, input, border, button } }, radius, font, heading_font, button_shape, shadow, field_style, appearance, density, label_position, button_placement, button_sticky, form_width, header … (form_theme_reference)'), unset: z.array(z.string()).max(50).optional().describe('Override paths to remove (e.g. colors.light.accent)'), use: z.literal('workspace').optional().describe('Back to the workspace theme'), theme_id: z.string().uuid().optional().describe('Use this saved form theme') }).strict(),
  z.object({ op: z.literal('header'), set: patchObj.optional().describe('Header keys to set: enabled, image (default | workspace_logo | upload | none), image_url, image_alt, title, subtitle, align (left | center), banner'), unset: z.array(z.string()).max(20).optional().describe('Header keys to remove') }).strict(),
  z.object({ op: z.literal('update_button'), id: z.string().describe('Button id'), set: patchObj.optional().describe('Button keys to set (label, style, icon, size, color, hidden …)'), unset: z.array(z.string()).max(20).optional().describe('Button keys to remove') }).strict(),
])

export const formPatchBodyShape = {
  ops: z.array(formPatchOp).min(1).max(200).describe('Changes, applied in order: move_field, set_columns, set_span, update_field, add_section, update_section, remove_section, update_page, theme, header, update_button'),
  save_to: z.enum(['published', 'draft']).optional().describe('published (default): a new version at once. draft: the working draft (publish it with forms_publish / POST /forms/{id}/publish)'),
  expected_version: z.number().int().optional().describe('published: the version you read; 409 and nothing saved when the form is on another one'),
  expected_updated_at: z.string().max(40).nullable().optional().describe('draft: the draft updated_at you read; 409 and nothing saved when it was saved since'),
}
export const formPatchBody = z.object(formPatchBodyShape)

export const patchFormEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/patch', operationId: 'patchForm', tags,
  summary: 'Change a form\'s layout and design in small steps (move fields, columns, sections, labels, theme keys) without resending it',
  description: `Applies the ops to the form (or its draft, save_to draft) and saves only the parts that changed, with the same validation, checks and accessibility gate as PATCH /forms/{id} / PUT /forms/{id}/draft. Any failing op saves nothing (400). Returns applied (what changed), changed_parts and the new version or draft_updated_at — not the form. ${VERSION_NOTE}`,
  permission: 'forms.edit', params: idParams, body: formPatchBody,
  response: z.looseObject({ form_id: z.string(), saved_to: z.enum(['published', 'draft']), applied: z.array(z.string()), changed_parts: z.array(z.string()) }),
  cli: { resource: 'forms', verb: 'patch', positional: ['id'] },
})

export const deleteFormEndpoint = defineEndpoint({
  method: 'DELETE', path: '/forms/{id}', operationId: 'deleteForm', tags,
  summary: 'Delete a form with its versions, submissions, stored files and grants (409 with the usages while a workflow uses it, or while it is on legal hold)', permission: 'forms.delete',
  params: idParams, response: deletedResponse,
  cli: { resource: 'forms', verb: 'delete', positional: ['id'] },
})

export const duplicateFormEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/duplicate', operationId: 'duplicateForm', tags,
  summary: 'Copy a form into a new form (version 1)', permission: 'forms.edit',
  params: idParams, body: formDuplicateBody, successStatus: 201, response: itemResponse('form'),
  cli: { resource: 'forms', verb: 'duplicate', positional: ['id'] },
})

export const listFormVersionsEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/{id}/versions', operationId: 'listFormVersions', tags,
  summary: 'List a form\'s versions (newest first, without content)', description: VERSION_NOTE,
  permission: 'forms.view', params: idParams, query: paginationQuery,
  response: listResponse('versions'), listKey: 'versions',
  cli: { resource: 'forms', verb: 'versions', positional: ['id'] },
})

export const getFormVersionEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/{id}/versions/{version}', operationId: 'getFormVersion', tags,
  summary: 'Get one form version snapshot (fields, layout, theme)', permission: 'forms.view',
  params: formVersionParams, response: itemResponse('version'),
  cli: { resource: 'forms', verb: 'version', positional: ['id', 'version'] },
})

export const listFormUsagesEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/{id}/usages', operationId: 'listFormUsages', tags,
  summary: 'Where a form is used (workflow drafts and active published versions)', description: USAGE_NOTE,
  permission: 'forms.view', params: idParams,
  response: z.looseObject({ usages: z.array(looseObject) }), listKey: 'usages',
  cli: { resource: 'forms', verb: 'usages', positional: ['id'] },
})

export const formDraftBody = z.object({
  fields: z.array(looseObject).max(200).optional().describe('Field definitions (omitted: kept from the draft, or the published form for a new draft)'),
  layout: looseObject.nullable().optional().describe('Grid layout'),
  theme: looseObject.nullable().optional().describe('Theme reference'),
  buttons: z.array(looseObject).max(8).nullable().optional().describe(BUTTONS_NOTE),
  header: looseObject.nullable().optional().describe(HEADER_NOTE),
  expected_updated_at: z.string().max(40).nullable().optional().describe('The draft\'s updated_at you last read (null: you saw no draft): 409 when someone saved or started it since. Omitted: last save wins.'),
})

export const formPublishBody = z.object({
  note: z.string().max(1000).nullable().optional().describe('What changed (stored on the new version, shown in the version history)'),
})

const draftReviewerPrincipal = z.object({
  type: z.enum(['user', 'team']).describe('user or team'),
  id: z.string().describe('User id or team id'),
})

export const formDraftReviewersBody = z.object({
  reviewers: z.array(draftReviewerPrincipal).min(1).max(50).describe('People and teams who may preview the draft (at most 50)'),
  note: z.string().max(1000).nullable().optional().describe('A note for them (shown in the notification)'),
})

const draftParams = z.object({ id: z.string().describe('Form id'), reviewerId: z.string().describe('Reviewer id (from GET /forms/{id}/draft/reviewers)') })

export const getFormDraftEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/{id}/draft', operationId: 'getFormDraft', tags,
  summary: 'Get a form\'s working draft (content, who saved it, publish problems)', description: `available is false until the drafts migration is applied; draft is null when the form has no unpublished changes; publish_problems lists what would block publishing. ${DRAFT_NOTE}`,
  permission: 'forms.edit', params: idParams, response: z.looseObject({ available: z.boolean(), form: looseObject, draft: looseObject.nullable(), publish_problems: z.array(z.string()) }),
  cli: { resource: 'forms', verb: 'draft', positional: ['id'] },
})

export const saveFormDraftEndpoint = defineEndpoint({
  method: 'PUT', path: '/forms/{id}/draft', operationId: 'saveFormDraft', tags,
  summary: 'Save the form\'s working draft (not visible to others until published)', description: `Creates or replaces the draft; fields you omit are kept. Lighter checks than publishing (shape, limits, theme); publish_problems says what would block publishing. mode is draft, or live when drafts are not available on this server (then the change was published as a new version, like PATCH). ${DRAFT_NOTE} ${FIELDS_NOTE}`,
  permission: 'forms.edit', params: idParams, body: formDraftBody,
  response: z.looseObject({ mode: z.enum(['draft', 'live']) }),
  cli: { resource: 'forms', verb: 'draft-save', positional: ['id'] },
})

export const discardFormDraftEndpoint = defineEndpoint({
  method: 'DELETE', path: '/forms/{id}/draft', operationId: 'discardFormDraft', tags,
  summary: 'Discard the form\'s draft (the published version is untouched; reviewers lose access)', description: DRAFT_NOTE,
  permission: 'forms.edit', params: idParams, response: z.looseObject({ discarded: z.literal(true), form_id: z.string() }),
  cli: { resource: 'forms', verb: 'draft-discard', positional: ['id'] },
})

export const compareFormDraftEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/{id}/draft/compare', operationId: 'compareFormDraft', tags,
  summary: 'Compare the draft with the published version', description: `diff: fields added / removed / changed (with the settings that changed), rules added / removed / changed, layout_changed, theme_changed, buttons_changed, header_changed, and lines (a readable summary). ${DRAFT_NOTE}`,
  permission: 'forms.edit', params: idParams, response: z.looseObject({ published_version: z.number(), has_draft: z.boolean(), diff: looseObject }),
  cli: { resource: 'forms', verb: 'draft-compare', positional: ['id'] },
})

export const publishFormDraftEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/publish', operationId: 'publishFormDraft', tags,
  summary: 'Publish the form\'s draft as a new version', description: `Runs the same validation, permission checks and accessibility gate as a save (400 with the problem when it fails), bumps version, stores the snapshot with the note and the publisher, clears the draft (its reviewers lose access) and records an audit entry (event audit.form.publish). 404 when there is no draft. ${DRAFT_NOTE}`,
  permission: 'forms.edit', params: idParams, body: formPublishBody, response: z.looseObject({ form: looseObject, version: z.number(), version_changed: z.boolean() }),
  cli: { resource: 'forms', verb: 'publish', positional: ['id'] },
})

export const listFormDraftReviewersEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/{id}/draft/reviewers', operationId: 'listFormDraftReviewers', tags,
  summary: 'Who the form\'s draft is shared with', description: DRAFT_NOTE,
  permission: 'forms.edit', params: idParams, response: z.looseObject({ form_id: z.string(), has_draft: z.boolean(), reviewers: z.array(looseObject) }), listKey: 'reviewers',
  cli: { resource: 'forms', verb: 'draft-reviewers', positional: ['id'] },
})

export const addFormDraftReviewersEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/draft/reviewers', operationId: 'addFormDraftReviewers', tags,
  summary: 'Share the form\'s draft with people and teams (read-only preview)', description: `They may open the draft preview without Edit forms; people named directly get a notification and an email, members of a team of at most 25 a notification. Already-shared ones are left as they are. 409 when the form has no draft. ${DRAFT_NOTE}`,
  permission: 'forms.edit', params: idParams, body: formDraftReviewersBody, successStatus: 201,
  response: z.looseObject({ form_id: z.string(), added: z.array(looseObject), existing: z.number(), notified: z.number(), preview_path: z.string() }),
  cli: { resource: 'forms', verb: 'draft-share', positional: ['id'] },
})

export const removeFormDraftReviewerEndpoint = defineEndpoint({
  method: 'DELETE', path: '/forms/{id}/draft/reviewers/{reviewerId}', operationId: 'removeFormDraftReviewer', tags,
  summary: 'Stop sharing the form\'s draft with a person or team', description: DRAFT_NOTE,
  permission: 'forms.edit', params: draftParams, response: z.looseObject({ form_id: z.string(), removed: looseObject }),
  cli: { resource: 'forms', verb: 'draft-unshare', positional: ['id', 'reviewerId'] },
})

export const restoreFormVersionEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/versions/{version}/restore', operationId: 'restoreFormVersionAsDraft', tags,
  summary: 'Restore a version as the form\'s draft', description: `Copies the version's content into the draft (replacing any draft); nothing changes for others until it is published. ${DRAFT_NOTE}`,
  permission: 'forms.edit', params: formVersionParams, response: z.looseObject({ mode: z.literal('draft'), restored_version: z.number() }),
  cli: { resource: 'forms', verb: 'version-restore', positional: ['id', 'version'] },
})

const GOVERNANCE_NOTE = 'Governance: the retention policy assigned to the form governs its submissions (assign it with POST /retention-policies/assign, target_type form; purge modes delete due submissions and their stored files), and a legal hold keeps every submission and file and blocks deleting the form. Grants on the form (View, Submit) are managed with /object-permissions (object_type form).'

export const formLegalHoldBody = z.object({
  hold: z.boolean().describe('true places the form on legal hold, false releases it'),
  reason: z.string().max(500).nullable().optional().describe('Why the form is held (case or matter reference)'),
})

export const getFormGovernanceEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/{id}/governance', operationId: 'getFormGovernance', tags,
  summary: 'A form\'s retention policy, legal hold and submission count', description: GOVERNANCE_NOTE,
  permission: 'forms.view', params: idParams, response: itemResponse('governance'),
  cli: { resource: 'forms', verb: 'governance', positional: ['id'] },
})

export const setFormLegalHoldEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/legal-hold', operationId: 'setFormLegalHold', tags,
  summary: 'Place or release a legal hold on a form (nothing of it is purged or deleted while held)', description: GOVERNANCE_NOTE,
  permission: 'team.change_roles', params: idParams, body: formLegalHoldBody, response: itemResponse('form'),
  cli: { resource: 'forms', verb: 'legal-hold', positional: ['id'] },
})

export const listFormThemesEndpoint = defineEndpoint({
  method: 'GET', path: '/form-themes', operationId: 'listFormThemes', tags: themeTags,
  summary: 'List saved form themes', permission: 'forms.view',
  query: paginationQuery.extend({ search: z.string().optional().describe('Name contains') }),
  response: listResponse('form_themes'), listKey: 'form_themes',
  cli: { resource: 'form-themes', verb: 'list' },
})

export const createFormThemeEndpoint = defineEndpoint({
  method: 'POST', path: '/form-themes', operationId: 'createFormTheme', tags: themeTags,
  summary: 'Create a saved form theme', description: 'Overrides are validated; a theme whose own text/background contrast is below 3:1 is refused.',
  permission: 'forms.edit', body: formThemeCreateBody, successStatus: 201,
  response: itemResponse('form_theme'),
  cli: { resource: 'form-themes', verb: 'create' },
})

export const getFormThemeEndpoint = defineEndpoint({
  method: 'GET', path: '/form-themes/{id}', operationId: 'getFormTheme', tags: themeTags,
  summary: 'Get a saved form theme', permission: 'forms.view',
  params: idParams, response: itemResponse('form_theme'),
  cli: { resource: 'form-themes', verb: 'get', positional: ['id'] },
})

export const updateFormThemeEndpoint = defineEndpoint({
  method: 'PATCH', path: '/form-themes/{id}', operationId: 'updateFormTheme', tags: themeTags,
  summary: 'Update a saved form theme (forms using it pick the change up)', permission: 'forms.edit',
  params: idParams, body: formThemeUpdateBody, response: itemResponse('form_theme'),
  roundTrip: { unwrap: 'form_theme' },
  cli: { resource: 'form-themes', verb: 'update', positional: ['id'] },
})

export const deleteFormThemeEndpoint = defineEndpoint({
  method: 'DELETE', path: '/form-themes/{id}', operationId: 'deleteFormTheme', tags: themeTags,
  summary: 'Delete a saved form theme (409 while a form or step uses it)', permission: 'forms.delete',
  params: idParams, response: deletedResponse,
  cli: { resource: 'form-themes', verb: 'delete', positional: ['id'] },
})

const subTags = ['Form submissions']

/** Form parameters / variables in a request: untrusted input, re-validated against the saved declarations. */
export const formParamsField = z.record(z.string(), z.unknown()).optional().describe('The form\'s parameters by name ({{param.<name>}}), as a link would pass them (/f/<id>?customer=ALFKI). Unknown names are ignored; values are coerced to the declared type and validated; defaults fill the rest. Untrusted: they only fill placeholders in the saved form, so they can narrow a base filter but never widen it')
export const formVariablesField = z.record(z.string(), z.unknown()).optional().describe('The form\'s variables by name ({{var.<name>}}): declared names only, typed and size-bounded; initial values fill the rest')

export const formSubmitBody = z.object({
  values: z.record(z.string(), z.unknown()).optional().describe('Field values keyed by field key (validated like a task form: types, required, rules, people, lookup values against their source; a list field takes an array of row objects keyed by its column keys)'),
  button_id: z.string().max(40).optional().describe('The button pressed (default: the first submitting button); its start-workflow actions run'),
  idempotency_key: z.string().min(8).max(100).optional().describe('Repeating a key returns the first submission instead of submitting again'),
  params: formParamsField,
  variables: formVariablesField,
  target_version: z.string().max(200).optional().describe('Forms bound to an external record (a data target an extension provides): the record version (ETag) read when the form opened. The write fails with 409 / 412 when the record changed since; omit to overwrite'),
})

const submissionFilters = paginationQuery.extend({
  submitted_by: z.string().optional().describe('Only this submitter (user id)'),
  button_id: z.string().optional().describe('Only submissions with this button'),
  source: z.enum(['standalone', 'task', 'api', 'anonymous']).optional().describe('Where it was submitted (anonymous: a public form link)'),
  since: z.string().optional().describe('ISO 8601: submitted at or after'),
  until: z.string().optional().describe('ISO 8601: submitted at or before'),
})

const SUBMISSION_NOTE = 'Everyone sees their own submissions; forms.edit sees all of the workspace\'s. Each submission carries `submission`, the metadata workflows see as {{submission.*}}: id, reference (the short reference people see), submitted_at, submitted_by { id, name, email }, form { id, name, version }, source (page, run_dialog, api or task), button, outcome, task_id, url_params (always {} here: URL parameters are not stored).'

export const submitFormEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/submit', operationId: 'submitForm', tags: subTags,
  summary: 'Submit a reusable form', permission: 'forms.submit',
  description: 'Validates the values on the server, records a submission, runs the button\'s start-workflow actions (queued, attributed to the caller) and fires "Form submitted" triggers. Returns the submission, the effects the button shows (messages, success screen, redirect) and the started runs.',
  params: idParams, body: formSubmitBody, successStatus: 201,
  response: z.looseObject({ submission: looseObject, effects: looseObject, runs: z.array(looseObject), table_changes: z.array(looseObject).optional().describe('"For each changed row" rules the button ran: { field, target, total, succeeded, failed, skipped, text, results [{ kind, key, action, status, error?, id?, http_status? }] }'), replayed: z.boolean().optional(), data_target: looseObject.optional().describe('Forms bound to an external record: { label, record { id, label, url }, version } the provider wrote') }),
  cli: { resource: 'forms', verb: 'submit', positional: ['id'] },
})

export const listFormSubmissionsEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/{id}/submissions', operationId: 'listFormSubmissions', tags: subTags,
  summary: 'List a form\'s submissions (newest first)', description: SUBMISSION_NOTE, permission: 'forms.submit',
  params: idParams, query: submissionFilters,
  response: listResponse('submissions'), listKey: 'submissions',
  cli: { resource: 'forms', verb: 'submissions', positional: ['id'] },
})

export const getFormSubmissionEndpoint = defineEndpoint({
  method: 'GET', path: '/form-submissions/{id}', operationId: 'getFormSubmission', tags: subTags,
  summary: 'Get one form submission (values, button, runs started)', description: SUBMISSION_NOTE, permission: 'forms.submit',
  params: idParams, response: itemResponse('submission'),
  cli: { resource: 'form-submissions', verb: 'get', positional: ['id'] },
})

export const lookupFormFieldEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/lookup', operationId: 'lookupFormField', tags: subTags,
  summary: 'Suggestions for an Autocomplete / lookup field of a reusable form', permission: 'forms.submit',
  description: 'Runs the lookup stored on the form (latest version) — never a config from the request — with the configured columns / fields only. Rate limited per user (429).',
  params: idParams,
  body: z.object({ field_key: z.string().min(1).max(64), query: z.string().max(500).optional(), values: z.record(z.string(), z.unknown()).optional(), resolve: z.array(z.string().max(1000)).max(50).optional().describe('Resolve these stored values to their items (display labels) instead of searching'), params: formParamsField, variables: formVariablesField }),
  response: z.looseObject({ items: z.array(looseObject), truncated: z.boolean().optional(), cached: z.boolean().optional(), too_short: z.boolean().optional() }),
  cli: { resource: 'forms', verb: 'lookup', positional: ['id'] },
})

const ACCESSIBILITY_NOTE = 'Runs the WCAG 2.2 AA checker (labels, instructions, error messages, focus order, headings, language, input purpose / autocomplete, steps, timing, header image alt text, buttons, custom controls, target size, and colour contrast of the form theme on the workspace theme in light and dark). Returns score (0-100, 100 = no findings), findings [{ id, rule, severity (critical, serious, moderate, minor, review), wcag [success criteria], level, field_key?, mode?, message, help, fix? { kind, label, field_key?, patch, prompt? } }], summary counts, passed rules and the workspace policy ({ mode: off | warn | block, min_score, passes }). With mode block, saving a form below min_score is refused.'

export const checkFormAccessibilityEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/accessibility', operationId: 'checkFormAccessibility', tags,
  summary: 'Check a form against WCAG 2.2 AA (score, findings, fixes)', description: ACCESSIBILITY_NOTE,
  permission: 'forms.view', params: idParams,
  body: z.object({
    definition: looseObject.nullable().optional().describe('An unsaved definition to check instead of the latest version: { fields, layout?, theme?, buttons?, header? }'),
  }).optional(),
  response: z.looseObject({
    form_id: z.string(), form_version: z.number(), checked: z.enum(['saved', 'definition']),
    score: z.number(), findings: z.array(looseObject), summary: looseObject, passed: z.array(looseObject), policy: looseObject,
  }),
  cli: { resource: 'forms', verb: 'check-accessibility', positional: ['id'] },
})


/** Body of the Data table query endpoints (forms and tasks). */
export const dataTableQueryBody = z.object({
  field_key: z.string().min(1).max(64).describe('Key of a Data table field of the form'),
  query: z.object({
    search: z.string().max(200).optional().describe('Search text (matched against the visible text / choice columns)'),
    filters: z.array(z.object({
      column: z.string().max(200),
      operator: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains', 'starts_with', 'in', 'is_set', 'is_not_set']),
      value: z.string().max(200).optional(),
    })).max(10).optional().describe('Column filters — only on columns the author marked filterable; they narrow the author\'s base filter, never widen it'),
    sort: z.array(z.object({ column: z.string().max(200), direction: z.enum(['asc', 'desc']).optional() })).max(3).optional().describe('Only on columns the author marked sortable (default: the field\'s sort)'),
    page: z.number().int().min(1).max(1000).optional(),
    page_size: z.number().int().min(1).max(100).optional().describe('At most the field\'s page size'),
  }).optional(),
  values: z.record(z.string(), z.unknown()).optional().describe('The form\'s current values, for {{form.<key>}} in the base filter / API inputs'),
  params: formParamsField.describe('Reusable forms: the form\'s parameters by name ({{param.<name>}} in the base filter / API inputs), re-validated against the declarations; a task form uses the parameters its workflow step passed and ignores these'),
  variables: formVariablesField,
})

export const dataTableQueryResponse = z.object({
  rows: z.array(z.object({ key: z.string().describe('The row key (key column)'), values: z.record(z.string(), z.unknown()).describe('The selected columns only') })),
  total: z.number().nullable().describe('Matching rows (null: the API does not say)'),
  page: z.number(), page_size: z.number(),
  has_more: z.boolean().optional(),
  applied_locally: z.array(z.string()).optional().describe('API sources: what the server applied to the fetched rows (search, filters, sort, page) because the API does not'),
  truncated: z.boolean().optional(),
})

const DATA_TABLE_NOTE = 'Runs the query stored on the form\'s Data table field — the source (data table or API reference), selected columns, base filter, sort and page size come from the saved definition, never from the request. Column filters and sorts are accepted only on the columns the author allows and are ANDed onto the base filter. Only the selected columns are returned. Data table sources need data.view (the caller\'s own access applies) unless the author turned on open access. Rate limited per user (429).'

export const queryFormDataTableEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/data-table', operationId: 'queryFormDataTable', tags: subTags,
  summary: 'Rows of a Data table field of a reusable form (search, filters, sort, page)', permission: 'forms.submit',
  description: DATA_TABLE_NOTE,
  params: idParams, body: dataTableQueryBody, response: dataTableQueryResponse,
  cli: { resource: 'forms', verb: 'data-table', positional: ['id'] },
})

const DATA_SOURCE_NOTE = 'The data source the form is bound to (data binding) and its fields, in one shape for every source: kind none | table (layout.data_binding, a Data table) | reference (layout.data_binding, an API reference; read only) | target (layout.data_target, an extension\'s records such as a SharePoint list item, bound by that extension). description { title, link?, facts [{ label, value }] (what loads, what saves), sourceFields [{ key, label, typeLabel, fieldTypes (form field types that can hold it, the suggested first; empty = cannot be bound), required?, readOnly?, multi?, choices?, lookup?, help?, group? (columns | lookups | system | fields | nested), isNew? }], mappings [{ field (form field key), source (source field key) | null, locked?, note? }], notes [{ severity, message }] }, bind (the mapping can be changed), locked (bound by an extension), writable (submissions are written to the source). To bind a field, create it and add { <field key>: <source key> } to layout.data_binding.fields in a form update (or save the draft); the binding\'s load / save rules (ids data_binding_*) are generated from it.'

export const describeFormDataSourceEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/{id}/data-source', operationId: 'describeFormDataSource', tags,
  summary: 'Describe the form\'s data source (data binding): source fields and the mapping', description: DATA_SOURCE_NOTE,
  permission: 'forms.view', params: idParams,
  body: z.object({
    definition: looseObject.nullable().optional().describe('An unsaved definition to describe instead of the latest version: { fields, layout? }'),
  }).optional(),
  response: z.looseObject({
    form_id: z.string(), form_version: z.number(), checked: z.enum(['saved', 'definition']),
    kind: z.enum(['none', 'table', 'reference', 'target']), label: z.string(), description: looseObject.nullable(), bind: z.boolean(), locked: z.boolean(), writable: z.boolean(),
  }),
  cli: { resource: 'forms', verb: 'data-source', positional: ['id'] },
})

export const checkFormSystemNameEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/system-name-check', operationId: 'checkFormSystemName', tags,
  summary: 'Check a form system name (format and availability)',
  description: `${SYSTEM_NAME_NOTE} Pass form_id when renaming a form (its own name is available to it). redirects_from_form is set when another form's shared links still redirect from this name (taking it moves those links to this form).`,
  permission: 'forms.view',
  query: z.object({
    system_name: z.string().max(200).describe('The name to check'),
    form_id: z.string().optional().describe('The form being renamed (omit for a new form)'),
  }),
  response: z.object({
    system_name: z.string(),
    available: z.boolean(),
    reason: z.string().nullable().describe('Why not, when not available'),
    redirects_from_form: z.string().nullable(),
  }),
  cli: { resource: 'forms', verb: 'check-system-name', positional: ['system_name'] },
})

export const getFormLinksEndpoint = defineEndpoint({
  method: 'GET', path: '/forms/{id}/links', operationId: 'getFormLinks', tags,
  summary: 'The links of a form: friendly link, form page and public link',
  description: 'friendly_url is https://<subdomain>.<base domain>/form/<system_name> when the workspace has an address (null otherwise); form_url is the /f/<id> page; public_url is the anonymous /p/<token> link when anonymous responses are live.',
  permission: 'forms.view', params: idParams,
  response: z.object({
    friendly_url: z.string().nullable(),
    system_name: z.string().nullable(),
    workspace_url: z.string().nullable(),
    form_url: z.string(),
    public_url: z.string().nullable(),
  }),
  cli: { resource: 'forms', verb: 'links', positional: ['id'] },
})

const boolish = z.union([z.boolean(), z.enum(['true', 'false', '1', '0', 'on', 'off'])]).transform((v) => v === true || v === 'true' || v === '1' || v === 'on')
const listish = z.union([z.array(z.string().max(200)).max(40), z.string().max(4000)]).transform((v) => (Array.isArray(v) ? v : v.split(',').map((x) => x.trim()).filter(Boolean)))

export const infopathImportBody = z.object({
  file_base64: z.string().min(1).describe('The InfoPath form template (.xsn), or a .zip of its extracted source files, base64. With multipart/form-data: the `file` field.'),
  file_name: z.string().max(200).optional().describe('The file name (default form.xsn); re-imports are matched by it'),
  dry_run: boolish.optional().describe('true = analyse only: the report and the forms that would be made; nothing is stored'),
  mode: z.enum(['per_view', 'combined']).optional().describe('per_view (default): one form per InfoPath view, "<Form> — <View>"; combined: one form with each view as a step'),
  pages: z.enum(['steps', 'tabs']).optional().describe('With mode combined: the views as steps (default) or as tabs'),
  views: listish.optional().describe('Views to import (names; default all)'),
  name: z.string().max(100).optional().describe('Base form name (default the InfoPath form\'s title)'),
  tag: z.string().max(40).optional().describe('An extra tag (the form name and "infopath" are always added)'),
  existing: z.enum(['new', 'update']).optional().describe('Forms an earlier import of this file made (matched by file name + view): update them (a new version each) or create new forms (default)'),
  create_table: boolish.optional().describe('Also create a data table for the submissions (a child table per repeating table) and a draft "save submissions" workflow (data.create and workflows.create / edit)'),
  available_in_menu: boolish.optional().describe(AVAILABLE_NOTE),
})

export const importInfoPathEndpoint = defineEndpoint({
  method: 'POST', path: '/forms/import/infopath', operationId: 'importInfoPathForm', tags: ['Forms'],
  summary: 'Import an InfoPath form (.xsn): analyse it (dry_run) or create one UserTasks form per view, with its rules and validation',
  description: 'Reads the .xsn (a CAB archive; MSZIP or uncompressed — LZX is refused with a message) or a .zip of its source files: views, controls, labels, repeating tables (→ List fields), sections, defaults, rules (→ form rules), data validation, calculations, conditional formatting, data connections, buttons and roles. Anything that cannot be converted is kept as a disabled rule with the original XPath in its notes and listed in the report (report.items; report_markdown). The file is never stored. Up to 20 MB (INFOPATH_MAX_MB); hosted instances accept request bodies up to about 4.5 MB. Created forms carry layout.source { kind: infopath, file_name, view, hash } so a re-import can update them (existing: update). dry_run needs forms.view; an import needs forms.edit.',
  permission: 'forms.view',
  body: infopathImportBody, successStatus: 200,
  multipart: { files: { file: { name: 'file_name', content: 'file_base64' } } },
  response: z.looseObject({
    file_name: z.string(), hash: z.string(), report: looseObject, forms: z.array(looseObject), existing: z.array(looseObject), markdown: z.string(),
    created: z.array(looseObject).optional(), updated: z.array(looseObject).optional(), table: looseObject.optional(), workflow: looseObject.nullable().optional(), warnings: z.array(z.string()).optional(),
  }),
  cli: { resource: 'forms', verb: 'import-infopath' },
})

export const formEndpoints = [
  listFormsEndpoint, createFormEndpoint, getFormEndpoint, updateFormEndpoint, patchFormEndpoint, deleteFormEndpoint,
  duplicateFormEndpoint, listFormVersionsEndpoint, getFormVersionEndpoint, listFormUsagesEndpoint,
  getFormGovernanceEndpoint, setFormLegalHoldEndpoint,
  getFormDraftEndpoint, saveFormDraftEndpoint, discardFormDraftEndpoint, compareFormDraftEndpoint, publishFormDraftEndpoint,
  listFormDraftReviewersEndpoint, addFormDraftReviewersEndpoint, removeFormDraftReviewerEndpoint, restoreFormVersionEndpoint,
  listFormThemesEndpoint, createFormThemeEndpoint, getFormThemeEndpoint, updateFormThemeEndpoint, deleteFormThemeEndpoint,
  submitFormEndpoint, listFormSubmissionsEndpoint, getFormSubmissionEndpoint, lookupFormFieldEndpoint, queryFormDataTableEndpoint,
  checkFormAccessibilityEndpoint, describeFormDataSourceEndpoint, checkFormSystemNameEndpoint, getFormLinksEndpoint, importInfoPathEndpoint,
]
