import type { McpToolServer } from '../server'
import type { McpContext } from '../server'
import { mcpErr, mcpOk } from '../server'
import { z } from 'zod'
import { fromMcpContext } from '@/lib/services/context'
import * as forms from '@/lib/services/forms'
import * as drafts from '@/lib/services/form-design-drafts'
import { getFormGovernance, setFormLegalHold } from '@/lib/services/form-governance'
import * as wizard from '@/lib/services/form-wizard'
import { analyzeInfoPathFile, decodeBase64File, importInfoPathFile } from '@/lib/services/infopath-import'
import { INFOPATH_LIMITS } from '@/lib/infopath/archive'
import { MCP_CORE_TOOL_DESCRIPTIONS, MCP_READABILITY_GUIDANCE } from '../descriptions'
import { formRuleVocabulary } from '@/lib/forms/form-rules'
import { messageOf } from './_util'
import { formPatchBodyShape } from '@/lib/api-schemas/forms'
import { patchForm, type FormPatchInput } from '@/lib/services/form-patch'

/*
 * Reusable task form and form theme tools. Thin wrappers over
 * lib/services/forms, which owns validation, versioning, the usage check on
 * delete, tenant filtering and audit (mutating tools are listed in
 * AUDITED_IN_SERVICE in ../authz). Reads need forms.view, create / update /
 * duplicate forms.edit, delete forms.delete.
 */

async function run(fn: () => Promise<unknown>) {
  try {
    return mcpOk(await fn())
  } catch (error) {
    return mcpErr(messageOf(error, 'Request failed'))
  }
}

const FIELDS_HELP = 'User Task field definitions: [{ key, label, type (text, textarea, rich_text, text_list, number, currency, email, phone, url, address, date, datetime, boolean, choice, multi_choice, user, lookup, attachments, data_table, list, repeating_section, label, image, signature, heading, divider, button, display_image, and the survey controls rating, nps, likert, matrix, slider, csat, ranking, image_choice, yes_no_maybe), required?, options?, display?, placeholder?, default?, help_text?, text_style? { label?, value? } (font styling: label = the field label / a List column header, value = the input or shown value / the column cells; each { size? xs|sm|base|lg|xl|2xl|<8-48>px, font? sans|serif|mono|calibri|segoe_ui|arial|verdana|tahoma|times_new_roman|georgia|courier_new or google:<Family> (any Google Fonts family, e.g. google:Lato — served from this site, never from Google), color? danger|warning|success|info|accent|neutral|muted|#rrggbb (kept readable in light and dark mode), bold?, italic?, underline? }; whitelisted values only, presentation only), read_only?, min?, max?, min_length?, max_length?, pattern?, min_date?, max_date?, currency?, survey? (survey controls: rating { icon? star|heart|thumb, half?, color? (#rrggbb, the filled symbols; default the form theme accent, else amber), low_label?, high_label? } with max = the scale 2–10 (default 5), value a number; nps { low_label?, high_label?, bands? }, value 0–10; likert: options = the scale points lowest first, value one of them; matrix { rows [{ key, label }] } with options = the columns, value { <row key>: <option> }; slider { step?, unit?, hide_value?, low_label?, high_label? } with min / max, value a number; csat { faces? 3|5 }, value 1…faces; ranking: options, value the options ordered best first; image_choice { multiple?, images? { <option>: "icon:<name>" | https URL }, columns? 2|3|4 }, value an option (a list when multiple); yes_no_maybe: options (default Yes, No, Maybe), value one of them), lookup? (type lookup: { source: table|reference, table_id?, search_columns?, match?, display_columns?, value_column? (default row_id), filters? [{ column, operator, value }], sort?, reference_id?, integration_id?, input_mappings? { <input>: "{{search}}" }, results_path?, display_fields?, value_field?, debounce_ms?, cache_ttl_s?, max_results?, min_chars?, multiple?, allow_free_text? (true: people can type a value that is not in the list — the typed text is stored as the value and label; also on List lookup columns), fill? [{ from, to }], display? "cards" (the source\'s records as cards to pick from — one, or several with multiple — the whole card clickable; same source, filters, authorisation and anonymous_read; the first max_results load without typing), cards? { image? (field with an https picture), image_style? cover|avatar, badge? (field), fields? [up to 6 fields], columns? 1-4 (default 2), select? (false: display only, nothing is picked) } }), attachments? (type attachments: { min_files?, max_files? (default 10), max_file_mb? (default 10), max_total_mb?, types? [documents|images|spreadsheets|pdf|any], custom_types? [".ext" | "mime/type"], camera? }; the value is a list of file objects; agents upload with files_upload and pass the file ids), image? (type image — one picture the person provides: { max_mb? (default 10, at most 20), camera? (phone camera, capture=environment), types? [png|jpeg|webp|gif] (default all), default_file? { name, url (https or storage://… from an uploaded form image), mime_type?, size? } }; the value is ONE file object (or null) uploaded like an attachment (checked by content, EXIF / GPS metadata stripped); {{form.<key>}} is that object), signature? (type signature — an electronic signature, not a cryptographic digital signature: { mode? draw|type|both (default both), statement?, capture_audit? (record IP and user agent), resign_on_change? (other answers changed after signing → sign again) }; the value is { file (PNG file object), method draw|type, typed_name?, signed_at, user_id?, user_name?, ip?, user_agent? } — user_id / user_name / signed_at / ip / user_agent are set by the server, never taken as sent), display_image? (type display_image — a static picture in the layout, no value: { src (https URL or the storage://… reference of an uploaded form image), alt (required: the text alternative), width? sm|md|lg|full (default md), align? left|center|right }), rich_text? (type rich_text — formatted text: { max_length? (characters of text, default 20000, at most 100000), toolbar? basic|full }; the value is sanitised HTML (p, br, strong, em, u, s, ul, ol, li, h3, h4, blockquote, code, a href https/mailto only — anything else removed by the server); the plain text is also stored as {{form.<key>_text}}; plain text sent becomes paragraphs), text_list? (type text_list — a bulleted / numbered / plain list of text items: { style? bulleted|numbered|plain (default bulleted), min_items?, max_items? (default 50), item_max_length? (default 500) }; the value is an array of strings (text with one item per line is accepted; blanks dropped); required = at least one item), address? (type address — Address autocomplete backed by a map connector: { connector_id (a google_maps / azure_maps connector of this workspace: connectors_list), countries? [ISO 3166 alpha-2, at most 15], allow_manual? (default true; false = the value must be a picked suggestion), output? formatted (default)|structured (the value is the address object), fill? { line1|line2|city|region|postcode|country|country_code|lat|lng|place_id: <other field key> } (copied on pick), public_lookup? (suggestions on public form links; default off) }; the value is the formatted address and the picked address is stored as {{form.<key>_address}} = { formatted, line1, line2, city, region, postcode, country, country_code, lat, lng, place_id, provider } (null when typed by hand); the connector is read on the server from the saved field and its key never reaches the browser), url_config? (type url — link display: { text_field? (key of a text field holding the link text), link_text? (static text), new_tab? (default true) }; the value stays the URL (http, https or mailto only); read-only views show the link text), user_config? (type user — { multiple?, allow_teams?, max? (multiple: default 20, at most 100) }; without multiple / allow_teams the value is one user id (unchanged); with either it is an array of { kind: user|team, id, name } — send ids ("user:<id>" / "team:<id>" or objects); the server checks they belong to the workspace and sets the names), display? (choice: dropdown|radio; multi_choice: checkboxes|listbox, absent = pills), data_table? (type data_table: { source: table|reference, mode: display|select|edit, table_id?, reference_id?, integration_id?, input_mappings? { <input>: "{{search}}|{{page}}|{{page_size}}|{{offset}}|{{sort}}|{{sort_dir}}|{{filter.<col>}}|{{form.<key>}}" }, results_path?, total_path?, columns [{ key, label, type text|number|date|choice|boolean, format? currency|percent|datetime, hidden?, sortable?, filterable?, read_only? (read-only when editing: existing rows keep it; the server drops a changed value), required?, default? (a new row from a new_row rule), options?, min?, max? }], key_column? (default row_id), base_filter? { match: all|any, conditions [{ column, operator, value }|group] } (values: constants, {{form.<key>}}, {{user.id|email|name}}, {{today}}, {{today-7d}}, {{now}}), sort? [{ column, direction }], page_size?, searchable?, multiple?, allow_add?, allow_delete?, max_rows?, open_access?, on_submit_pending? block|exclude|commit, row_commit_controls? }; select value = the selected rows; edit value = { added, updated [{ key, before, after, changed_fields }], deleted [{ key, before }] }), repeating_section? (type repeating_section = InfoPath\'s repeating section: a group of ANY controls (every type but data_table and custom; nested list / repeating_section up to 3 levels; a signature inside signs per item, stamped by the server like a field) repeated per item, each item a card with Add / Remove / Move / Collapse — repeating_section { fields [field definitions; inner keys are unique over the whole form], layout? { rows [{ columns 1-4, cells [{ field_key: <inner key>, span }] }], sections?, rules? [form rules run in each item: {{item.<key>}} / {{row.<key>}} = this item, {{parent.<key>}} = the item holding a nested section, {{form.<key>}} = the form] }, add_label?, item_title? ({{index}} 1-based, {{item.<key>}}), min_items?, max_items? (default 50, max 200), start_items?, allow_remove? (default true), allow_reorder? (default true), collapsible? (default true), confirm_remove?, totals? [{ field, fn sum|avg|count, label? }], key_field? (an inner key identifying an item: items the form opened with keep the stored value of each control an item rule makes read only) }; its value is an array of item objects keyed by the inner keys (the List shape: loop over it), with <key>_count and <key>_total_<field> / <key>_avg_<field> / <key>_count_<field> stored beside it; item errors come back at paths like expenses[1].amount; a bound dropdown inside an item may filter on {{item.<key>}} (a cascade within the item); the List rule actions (add_list_row, new_row, set_row_values, update_list_row, remove_list_row, clear_list, commit_row) and data / API outputs (to: <key>, columns) accept it as their List.), list? (type list — repeating rows kept in the submission, e.g. line items: { columns [{ key, label, type text|textarea|number|currency|date|choice|boolean|email|lookup|calculated|signature|list, width? (table column width: auto (default) | <n>px fixed 40–800 | <n>fr a share of the free width 0.25–10; phones scroll sideways), signature? (type signature: each row signs its own cell — { mode? draw|type|both, statement?, capture_audit? }; the cell is the Signature value { file (PNG), method, typed_name?, signed_at, user_id?, user_name? } with the signer and time set by the server; the PNG is uploaded with field_key "<list>.<column>" (nested "<list>.<child>.<column>"); a loop gets {{item.<column>.user_name}} / .signed_at / .file; not a key_column), list? (type list: a nested List — { columns, totals?, min_rows?, max_rows?, key_column? } — each row holds its own rows: [{ customer, lines: [{ sku, qty }] }]; at most 3 levels, 2000 rows over all levels; required = at least one nested row per row; each row also carries <column>_count and <column>_total_<child column>; the run gets {{form.<key>_<column>_count}}, {{form.<key>_<column>_counts}} (per row) and {{form.<key>_total_<column>_<child column>}}; List rule steps take child: <column> (level 3 "lines.serials") and parent_row current|selected|first|last|<n>|{{template}} to work on the nested List of that row — {{row.*}} the nested row, {{parent.*}} its parent; in a workflow loop over {{form.<key>}} then over {{item.<column>}}: the inner loop has {{item.*}} = the nested row and {{parent_item.*}} = the outer row), lookup? (lookup: an Autocomplete source; stores the value and <column>_label; filters may read {{row.<column>}}), hidden?, read_only? (read-only when editing: rows already in the list keep it — inline cells, Edit-row inputs and set_row_values / update_list_row leave it alone; a new row takes it before its first commit), required?, default?, placeholder?, help_text?, min?, max? (numbers: value; text: length), options? (choice), currency?, formula? (calculated: e.g. "quantity * unit_price", worked out on the server), validations? [{ if: { match, conditions [{ column: row.<column>|parent.<column> (nested List)|form.<field>|user.roles, operator, value }] }, message (placeholders {{row.x}}, {{form.x}}) }] (an error on this cell while the condition holds; checked again on the server), text_style? { label? (the header), value? (the cells) } }], min_rows?, max_rows?, row_validations? [{ if, message, column? }] (a row-level error, on the row or on column; any level), row_styles? [{ if (same subjects as validations), style { tone? success|warning|danger|info|neutral|accent, background?, text?, bold?, italic?, underline?, strike?, border?, icon?, size? (xs…2xl | <n>px), font? (a curated font key or google:<Family>), color? (theme token | #hex) }, column? }] (conditional styling: the row — or only the cell of column — takes the style while if holds; any level, up to 20; presentation only, shown in tables, cards, nested rows and the row pop-out), cell_rules? [{ if (same subjects as validations), column, hide?: true, read_only?: true }] (per row: while if holds for a row, that row\'s cell of column is hidden (an empty cell, the header stays; not required or checked) and / or read only (not required; the server keeps the value the cell had when the form opened — rows matched by key_column, else by position while the row count is unchanged); any level, up to 20), entry_mode? (absent: the list view — rows with Remove, filled by a form rule action add_list_row { list_field, values { <column>: "{{<input field>}}" }, require? [input keys], clear_fields? (default: the inputs the values read) }, usually on a button field’s button_click rule (a button field does nothing without button.actions or a rule { event: "button_click", target: <button key> } in layout.rules); remove_list_row { list_field, row? last|first|<n> }, clear_list { list_field }, edit_list_row { list_field, row, assign { <input>: "{{row.<column>}}" } } (the next add_list_row updates that row) and cancel_list_edit { list_field, fields } go with it; row_buttons, row_click (event list_row_click), inline_edit, selectable single|multiple (row: "selected" in list actions, confirm_text, empty_text; {{form.<list>_selected_count}}; button.requires_selection); inline: an editable table), totals? [{ column, fn sum|avg|count, label? }], display? auto|table|cards, row_editing? inline|popout|both (default both: cells in place plus an Open row icon and Add in form that open the row as a form in a dialog — one column below 768px in a full-screen sheet, two from 768px; popout: rows read-only, edited only in the form; phones use the pop-out whenever allowed; Save checks required / bounds / validations and commits the row, Cancel puts it back), row_form? { title? (template, e.g. "Expense: {{row.description}}"; {{row_number}}), layout? [{ column } | { section }] (field order with section headings; columns left out follow), hide_view_icon? (read-only Lists — submissions, completed tasks, a List read only on a step — otherwise always show a View row icon opening the row read-only, values formatted) }, on_submit_pending? block (default)|exclude|commit, row_commit_controls?, key_column? }; editable table rules on a List or an editable Data table (field: <key>): new_row { field, position?, values?, focus_column? } (a pending row, the current row: {{form.<field>_current_row.<column>}}, {{form.<field>_current_index}}), set_row_values { field, row current|selected|<n>, row_key?, values }, commit_row { field, row, commit_mode? stage|save_now (Data table: written now, {{result.id}}), on_success?, on_failure? }, discard_row, revert_row, delete_row { field, row, confirm_text?, commit_mode? }, refresh_table { field, keep_pending? ask }, open_row_form { field, row? current (default; else the row of the event)|selected|new (a pending row with the defaults — Cancel removes it)|first|last|<n>|{{template}}, child?, parent_row?, empty_text? } (opens the row in its pop-out form; a read-only List opens it to read); events row_created, row_values_changed, row_committed, row_commit_failed, cell_change; the value is an array of row objects [{ <column key>: value }] typed by the columns; required = at least one row; the run also gets {{form.<key>_count}} and per total {{form.<key>_total_<column>}} (sum) / _avg_ / _count_; a loop node over {{form.<key>}} gives {{item.<column>}}), label_config? (type label — display text, never an input: { expression? (a formula in the {{= }} expression language without the braces, e.g. {{form.qty}} * {{form.price}}, SUMPRODUCT(control.lines.rows, "qty", "price"), SUMIF(control.lines.rows, "status", "open", "amount"), SUM(MAP(control.lines.rows, "qty * price")); control.<table>.rows = the rows of the table, edits applied, added_rows / changed_rows / deleted_rows / selected_rows), format? (a cell format: { kind: text|number|integer|currency|percent|date|datetime|badge|boolean, decimals?, currency? (ISO code, default USD), percent_source? fraction|whole }; display only, the stored value stays a number; left out, a label that adds up currency fields or a List / Repeating section currency column shows as currency in that currency, else as a plain number), prefix?, suffix?, align?, size? sm|md|lg|xl, emphasis? normal|strong|muted, empty_text?, include? (store it with the submission — recomputed by the server, never taken as sent), hide_caption? }; without an expression, rules (Set values, API results) or the default fill it; rules react with event label_change and read {{control.<key>.value}}), dynamic? ({ <property>: binding } — options, default, min, max, min_date, max_date, placeholder, help_text, label, required, or props.<name> of a custom control; binding = { kind: expr, expr: "{{param.x}}|{{var.x}}|{{form.x}}" } | { kind: table, table_id, value?, label?, columns? [{ key, as? }], base_filter?, sort?, limit?, open_access?, anonymous_read?, restrict? } | { kind: reference, reference_id, input_mappings?, results_path?, value?, label?, columns?, base_filter?, sort?, limit?, anonymous_read? }; the static value is the fallback; the server re-resolves options / bounds on submit) }]'
const RULE_VOCABULARY = formRuleVocabulary()
/** The valid rule events, actions and condition operators, generated from the enums (lib/forms/form-rules.ts). */
const RULE_VOCABULARY_HELP = `. Valid rule events: ${RULE_VOCABULARY.events.join(', ')}. Rule actions: ${RULE_VOCABULARY.actions.join(', ')} (a Button field's own button.actions: ${RULE_VOCABULARY.button_actions.join(', ')}). Condition operators: ${RULE_VOCABULARY.operators.join(', ')}. Anything else is refused`
const LAYOUT_HELP = 'Optional grid: { rows: [{ columns: 1-4, cells: [{ field_key, span }] }] }; null = one full-width row per field. Steps / tabs: { mode: "steps" | "tabs", pages: [{ id, title, description?, icon?, visible_when?, rows }], page_settings?, rows: [] } (each field on exactly one page). Optional rules: [{ id, name?, disabled?, event, target?, if?: { match: "all" | "any", conditions: [{ column, operator, value? }] }, then: [actions] }] — When [event] → If [conditions] → Then [actions] (show_hide, enable_disable, read_only, set_style, set_values, copy_values, clear_values, set_state, field_error, block_submit, validate, go_to_page, message, prompt, open_link, submit, refresh, run_lookup, call_reference, start_workflow, apply_table_changes…); message: { text, title?, tone? (success | warning | error), style? (banner | inline), duration? (auto | next_action | sticky), seconds? (2-60) }; prompt (ask a question): { text, title?, tone?, prompt: { id?, display (banner | dialog), preset (ok | ok_cancel | yes_no | yes_no_cancel | custom), buttons: [{ value, label, style?, then?: [actions], continue? }], escape? } } — steps after it wait for the answer; event message_answered (target = prompt id) reads {{event.response}}; show_hide targets also take "column:<list>.<column>" (a whole List column: header and every cell, the table closes up; for a repeating section key, that inner control in every item; hidden-field semantics: not required, values kept); read_only: { mode (read_only | editable | toggle), targets: ["field:<key>" | "section:<key>" | "row:<key>" | "page:<id>" | "form:*" (the whole form)] } — the value shows and is still submitted but cannot be changed by the person (rules still can) and is not required; a section, step / tab or form covers its controls; buttons are not affected (use enable_disable); event always = read only while the condition holds; set_style (conditional styling, event always only): { targets: ["field:<key>" | "section:<key>"], style: { tone? (success | warning | danger | info | neutral | accent), background?, text?, bold?, italic?, underline?, strike?, border?, icon?, size? (xs…2xl | <n>px), font? (a curated font key or google:<Family>), color? (theme token | #hex) } } — the targets take the theme tone (each switch true or absent; a tone alone shades and colours) while the condition holds and lose it when it stops; several rules on one target merge, the later wins per property; presentation only (theme tokens, never CSS; also drawn in read-only views); use icon (and bold) so colour is not the only cue; {{event.row.<column>}}, {{event.value}}, {{user.email}} in templates; conditions may test user.roles / user.teams (the workspace role and team names and ids of the person: operator contains = has the role, neq = has not; judged on the server with its own view of the person, anonymous = none); layout.sections [{ key, title, optional?, collapsible?, … }] with rows[].section = <key>; layout.choice_groups [{ key, label, sections: [2-6 section keys on one page], default?, display? radio|tabs|dropdown }] = one of several sections shows at a time (InfoPath choice group): the chosen section key is submitted as <key> (validated; rules read {{form.<key>}}, set_values may set it, value_change target <key>), the fields of the other alternatives are not required and stored empty; layout.assistant = "on" | "off" turns the AI form assistant on or off for this form (absent = the workspace default)' + RULE_VOCABULARY_HELP
const CONTEXT_HELP = '; params: form parameters [{ name, label?, type text|number|boolean|date|text_list, default?, required?, source url|context, query_name?, allowed?, pattern?, min?, max?, include? }] (from /f/<id>?name=value or the embedding context: a User Task\'s form_params mapping, the Run dialog); variables: [{ name, label?, type text|number|boolean|date|text_list|object, initial? { kind constant|param|expression, value }, include? }] set by the set_variable rule action ({ type: "set_variable", variable, variable_mode set|clear|reset, value }) or call_reference results mapped to "var.<name>"; read as {{param.<name>}} / {{var.<name>}} in rules, defaults, Data table base filters, lookup filters and API mappings (untrusted input: the server re-validates them; include: true stores the value with the submission); submitted_page: the optional Submitted page { enabled, icon (check_circle | party | mail_sent | calendar_check | thumbs_up | clipboard_check | badge_check | send | heart | star | trophy | rocket | upload | none), icon_url?, icon_alt?, icon_color? (success | primary | #hex), heading?, subheading?, summary_fields?, note?, submit_another { enabled, label? }, close { enabled, label? } } shown after a submission unless a button redirects, closes or shows its own success screen; form_actions: { favorite?: false, draft?: false } hides the favourite heart / Save draft icon in the form\'s top-right corner (absent = both shown); animation: { style?: none | expressive, confetti?: true } the form\'s animation style (absent = subtle, the default; confetti: a light burst on a success-tone Submitted page with expressive)'
const THEME_HELP = 'Theme reference: { source: "workspace" } (default), { source: "custom", overrides: {...} } or { source: "saved", theme_id: <form theme id> }'
const OVERRIDES_HELP = 'Mini-theme overrides: { colors?: { light?: { accent, background, text, page, page_to, input, border, button }, dark?: {...same, the dark-mode palette} }, radius? (0-24), font? { source: google|system, family } (body; google = any Google Fonts family, served from this site), heading_font? { source, family } (titles and headings), button_shape? square|rounded|pill, shadow? none|subtle|medium|strong, field_style? outlined|filled|underline, appearance? workspace|system|light|dark, density? compact|comfortable, label_position? top|left, button_placement? left|right|full, button_sticky? boolean (keep the bar in view), form_width? narrow|normal|wide|full|custom, form_width_pct? 40-100 (custom), header? { enabled, title?, subtitle?, logo_url?, banner_color? } }. Unknown keys are refused; no raw CSS.'

const BUTTONS_HELP = 'Button bar: [{ id, label, kind (submit | cancel | draft | outcome | delete | link), style (primary | secondary | outline | danger), outcome?, hidden?, icon?, icon_after?, size? (sm|md|lg), color? (#rrggbb), visible_when? { field, operator, value? }, actions? [{ type: save_target | message | success_screen | start_workflow | task_action | redirect | close, operation?, conflict?, values?, options?, text?, title?, screen_button?, url?, workflow_id?, inputs?, task_action? { operation: complete | claim | reassign, target: { by: record, workflow_id, step?, variable, value: "{{ticket_id}}" } | { by: task_id, task_id }, outcome?, comment?, values? { <task field>: "{{field}}" }, assign_to?, if_none? } (acts on the open workflow task after the submission, as the submitter) }] }]; null = Submit + Cancel'
const HEADER_HELP = 'Header: { enabled, image (default | workspace_logo | upload | none), image_url?, title?, subtitle? ({{field}} placeholders), align? (left | center), banner? }; null = none'

const AVAILABLE_HELP = 'Available forms: list the form in the sidebar Forms menu of people given explicit access to it (a grant for them, their team or their role) who can submit forms; a setting, no new version'

const jsonObject = z.record(z.string(), z.any())

const BUTTON_RULE_HELP = 'Every button field needs button.actions or a rule { event: "button_click", target: <button key> } in layout.rules. A dead Add button next to a List with inputs keyed <list>_<column> gets its add_list_row rule automatically (auto_wired; require = the inputs of the required List columns — Add refuses with "Fill in <input> to add this <row>" and the inputs show *; never mark those inputs required themselves); other dead buttons come back in issues: fix them before you finish.'

/** A form row without the service's checks (reported at the top of the result). */
function withoutCheck<T extends { checks?: unknown }>(form: T): Omit<T, 'checks'> {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- omitted from the rest
  const { checks: _check, ...rest } = form
  return rest
}
const limitOf = (limit: number | undefined) => Math.max(1, Math.min(limit ?? 50, 100))

const SYSTEM_NAME_HELP = 'Friendly link name: /form/<system_name> on the workspace address. Lowercase a-z, 0-9 and hyphens, 3-60 characters; unique in the workspace. Omitted on create = suggested from the name. Renaming keeps the old name as a redirect; a setting (no new version).'

import { formFieldDependents } from '@/lib/services/dependents'
import { formReadabilityChecks, suggestFormLayout, FLAT_FORM_FIELDS } from '@/lib/forms/readability'

const AUTO_LAYOUT_HELP = `Default true: a flat layout (or none) with more than ${FLAT_FORM_FIELDS} fields is arranged (short fields two to a row, key-prefix groups as sections). false: as sent.`

/** The arranged layout for a create / update that sends a flat (or no) layout, and the readability tips of the result. */
function arranged(fields: unknown, layout: unknown, enabled: boolean | undefined) {
  if (enabled === false) return null
  const next = suggestFormLayout(fields, layout)
  return next ? { layout: next, summary: { outcome: 'arranged' as const, rows: next.rows.length, sections: (next.sections ?? []).map((x) => x.title) } } : null
}
const readabilityOf = (content: { fields?: unknown; layout?: unknown; buttons?: unknown }, description?: string | null) => {
  try {
    const checks = formReadabilityChecks({ fields: content.fields ?? [], layout: content.layout, buttons: content.buttons, description, checkDescription: description !== undefined })
    return { readability: checks, ...(checks.some((c) => c.severity === 'warning') ? { readability_next_step: 'readability lists what would make the form hard to follow (labels, flat layout, sections, button text). Fix each with the hinted forms_patch op.' } : {}) }
  } catch {
    return {}
  }
}

export function registerFormTools(server: McpToolServer, ctx: McpContext) {
  const svc = () => fromMcpContext(ctx)

  server.tool('forms_list', 'List reusable task forms (name, tags, version, field count, how many workflow steps use each). User Task nodes and task triggers link a form with config.form_id.', {
    search: z.string().optional().describe('Name or description contains'),
    tag: z.string().optional().describe('Only forms with this tag'),
    limit: z.number().optional().describe('Maximum results (default 50, hard cap 100)'),
    offset: z.number().optional().describe('Rows to skip'),
  }, async (args) => run(async () => {
    const { forms: rows, total } = await forms.listForms(svc(), { search: args.search, tag: args.tag }, { limit: limitOf(args.limit), offset: Math.max(0, args.offset ?? 0) })
    return { forms: rows, count: rows.length, total }
  }))

  server.tool('forms_get', 'Get a reusable form with its fields, grid layout, theme reference, current version and usages (workflow drafts follow the latest version; active published versions are pinned). The content is the PUBLISHED version; editors also get draft (who last saved the working draft, or null) and may pass version: "draft" for the draft\'s content.', {
    form_id: z.string().describe('Form ID'),
    version: z.enum(['published', 'draft']).optional().describe('published (default) or draft (forms.edit): the working draft\'s content when there is one (content says which)'),
  }, async (args) => run(async () => ({ form: await forms.getForm(svc(), args.form_id, { version: args.version }) })))

  server.tool('forms_create', `Create a reusable task form (version 1). Link it from a user_task node with config.form_id (the designer keeps a cached copy of the fields on the node). ${MCP_READABILITY_GUIDANCE.form} ${BUTTON_RULE_HELP}`, {
    name: z.string().describe('Form name (1-120 characters)'),
    description: z.string().optional().describe('Optional description'),
    tags: z.array(z.string()).optional().describe('Tags (lower-cased)'),
    fields: z.array(jsonObject).describe(FIELDS_HELP),
    layout: jsonObject.nullable().optional().describe(LAYOUT_HELP + CONTEXT_HELP),
    theme: jsonObject.optional().describe(THEME_HELP),
    buttons: z.array(jsonObject).nullable().optional().describe(BUTTONS_HELP),
    header: jsonObject.nullable().optional().describe(HEADER_HELP),
    available_in_menu: z.boolean().optional().describe(AVAILABLE_HELP),
    system_name: z.string().optional().describe(SYSTEM_NAME_HELP),
    auto_layout: z.boolean().optional().describe(AUTO_LAYOUT_HELP),
  }, async ({ auto_layout: autoLayout, ...args }) => run(async () => {
    const arrange = arranged(args.fields, args.layout, autoLayout)
    const input = arrange ? { ...args, layout: arrange.layout as unknown as Record<string, unknown> } : args
    const { checks: check, ...form } = await forms.createForm(svc(), input, { wireButtons: true })
    return { created: true, form, ...forms.buttonCheckResult(check), ...(arrange ? { layout_arranged: arrange.summary } : {}), ...readabilityOf({ fields: (form as { fields?: unknown }).fields ?? input.fields, layout: (form as { layout?: unknown }).layout ?? input.layout, buttons: (form as { buttons?: unknown }).buttons ?? input.buttons }, input.description ?? null) }
  }))

  server.tool('forms_import_infopath', 'Import a Microsoft InfoPath form template (.xsn, or a .zip of its extracted source files): dry_run: true analyses it and returns the report (views, fields, repeating tables → List fields, rules / validation / calculations / conditional formatting and how each converts, data connections, roles, code) and the forms it would make; without dry_run it creates one reusable form per view (mode per_view, "<Form> — <View>") or one form with the views as steps (mode combined), with the rules, validation and defaults it can translate. What cannot be translated is kept as a disabled rule with the original XPath in its notes, and listed in the report — nothing is dropped silently. existing: update updates the forms an earlier import of the same file made (layout.source). create_table also makes a data table for the submissions (child tables per List) and a draft "save submissions" workflow. The file is never stored. Needs forms.view (dry run) / forms.edit (import).', {
    file_base64: z.string().describe('The .xsn (or .zip of its source files), base64'),
    file_name: z.string().optional().describe('File name (default form.xsn); re-imports match by it'),
    dry_run: z.boolean().optional().describe('Analyse only (nothing is stored)'),
    mode: z.enum(['per_view', 'combined']).optional().describe('per_view (default) or combined (views as steps)'),
    pages: z.enum(['steps', 'tabs']).optional().describe('With mode combined: the views as steps (default) or as tabs'),
    views: z.array(z.string()).optional().describe('View names to import (default all)'),
    name: z.string().optional().describe('Base form name (default the InfoPath title)'),
    tag: z.string().optional().describe('Extra tag'),
    existing: z.enum(['new', 'update']).optional().describe('Update the forms an earlier import of this file made, or create new ones (default)'),
    create_table: z.boolean().optional().describe('Also create a data table + draft save workflow'),
    available_in_menu: z.boolean().optional().describe(AVAILABLE_HELP),
  }, async (args) => run(async () => {
    const bytes = decodeBase64File(args.file_base64, INFOPATH_LIMITS.maxInputBytes)
    const options = { mode: args.mode, pages: args.pages, views: args.views, name: args.name, tag: args.tag, existing: args.existing, create_table: args.create_table, available_in_menu: args.available_in_menu }
    const fileName = args.file_name || 'form.xsn'
    const result = args.dry_run ? await analyzeInfoPathFile(svc(), bytes, fileName, options) : await importInfoPathFile(svc(), bytes, fileName, options)
    // The Markdown repeats the report: agents get the structured report only.
    const { markdown: _markdown, ...rest } = result
    return { dry_run: Boolean(args.dry_run), ...rest }
  }))

  server.tool('forms_update', 'Update a reusable form. Supply only what changes. ' + MCP_READABILITY_GUIDANCE.form + ' ' + BUTTON_RULE_HELP + ' A change to fields, layout or theme creates a new version (published workflows stay pinned to theirs); name, description and tag edits do not. save_to: "draft" puts the content change in the form\'s working draft instead (not visible to others until forms_publish); settings (name, description, tags, menu, system name) still apply at once.', {
    form_id: z.string().describe('Form ID'),
    name: z.string().optional().describe('New name'),
    description: z.string().nullable().optional().describe('New description (null clears it)'),
    tags: z.array(z.string()).optional().describe('Replacement tag list'),
    fields: z.array(jsonObject).optional().describe(FIELDS_HELP),
    layout: jsonObject.nullable().optional().describe(LAYOUT_HELP + CONTEXT_HELP),
    theme: jsonObject.optional().describe(THEME_HELP),
    buttons: z.array(jsonObject).nullable().optional().describe(BUTTONS_HELP),
    header: jsonObject.nullable().optional().describe(HEADER_HELP),
    available_in_menu: z.boolean().optional().describe(AVAILABLE_HELP),
    system_name: z.string().optional().describe(SYSTEM_NAME_HELP),
    save_to: z.enum(['published', 'draft']).optional().describe('published (default): a content change is a new version at once. draft: it is saved to the working draft (forms_publish publishes it)'),
    auto_layout: z.boolean().optional().describe(AUTO_LAYOUT_HELP + ' Update: only a layout sent in the call.'),
  }, async (args) => run(async () => {
    const { form_id: id, save_to: saveTo, auto_layout: autoLayout, ...input } = args
    // A content change: the result carries readability tips; a flat layout sent with the call is arranged.
    const sendsContent = [input.fields, input.layout, input.buttons].some((v) => v !== undefined)
    const current = sendsContent ? await forms.getForm(svc(), id, { version: 'draft' }).catch(() => null) as { fields?: unknown; layout?: unknown; buttons?: unknown; description?: string | null } | null : null
    const arrange = input.layout !== undefined ? arranged(input.fields ?? current?.fields, input.layout, autoLayout) : null
    if (arrange) input.layout = arrange.layout as unknown as Record<string, unknown>
    const tips = () => (sendsContent ? { ...(arrange ? { layout_arranged: arrange.summary } : {}), ...readabilityOf({ fields: input.fields ?? current?.fields, layout: input.layout !== undefined ? input.layout : current?.layout, buttons: input.buttons !== undefined ? input.buttons : current?.buttons }) } : {})
    if (saveTo !== 'draft') {
      const { checks: check, ...form } = await forms.updateForm(svc(), id, input, { wireButtons: true })
      return { updated: true, form, ...forms.buttonCheckResult(check), ...tips() }
    }
    const { fields, layout, theme, buttons, header, ...settings } = input
    const ctx = svc()
    const hasSettings = Object.values(settings).some((v) => v !== undefined)
    const form = hasSettings ? await forms.updateForm(ctx, id, settings) : null
    const hasContent = [fields, layout, theme, buttons, header].some((v) => v !== undefined)
    const draft = hasContent ? await drafts.saveDesignDraft(ctx, id, { fields, layout, theme, buttons, header }, { wireButtons: true }) : null
    const check = draft?.mode === 'draft' ? draft.checks : draft?.form.checks
    return { updated: true, ...(draft?.mode === 'draft' ? { saved_to: 'draft', draft: draft.draft, publish_problems: draft.publish_problems } : draft ? { saved_to: 'published', form: withoutCheck(draft.form) } : {}), ...(form && !(draft?.mode === 'live') ? { form: withoutCheck(form) } : {}), ...forms.buttonCheckResult(check), ...tips() }
  }))

  // Layout / design edits in small steps (lib/services/form-patch.ts): no resending of fields, layout or theme.
  server.tool('forms_patch', MCP_CORE_TOOL_DESCRIPTIONS.forms_patch, {
    form_id: z.string().describe('Form ID'),
    ...formPatchBodyShape,
  }, async (args) => run(async () => {
    const { form_id: id, ...input } = args
    return patchForm(svc(), id, input as FormPatchInput, { wireButtons: true })
  }))

  // ── drafts (lib/services/form-design-drafts.ts) ──
  const DRAFT_HELP = 'A form has a published version (what everyone sees) and at most one working draft shared by its editors. Publishing makes the draft a new version (same validation as a save) and clears it.'

  server.tool('forms_draft_get', `Get a form's working draft: its content, who saved it and when, the version it started from and publish_problems (what would block publishing); draft is null when there are no unpublished changes; available is false until drafts are enabled on the server. ${DRAFT_HELP}`, {
    form_id: z.string().describe('Form ID'),
  }, async (args) => run(() => drafts.getDesignDraft(svc(), args.form_id)))

  server.tool('forms_draft_save', `Save a form's working draft (create or replace; omitted parts are kept). Others keep seeing the published version until forms_publish. Returns mode draft (or live when drafts are not enabled on the server: then the change was published as a new version) and publish_problems. ${DRAFT_HELP}`, {
    form_id: z.string().describe('Form ID'),
    fields: z.array(jsonObject).optional().describe(FIELDS_HELP),
    layout: jsonObject.nullable().optional().describe(LAYOUT_HELP + CONTEXT_HELP),
    theme: jsonObject.optional().describe(THEME_HELP),
    buttons: z.array(jsonObject).nullable().optional().describe(BUTTONS_HELP),
    header: jsonObject.nullable().optional().describe(HEADER_HELP),
  }, async (args) => run(async () => {
    const { form_id: id, ...content } = args
    const saved = await drafts.saveDesignDraft(svc(), id, content, { wireButtons: true })
    if (saved.mode === 'draft') {
      const { checks: check, ...rest } = saved
      return { ...rest, ...forms.buttonCheckResult(check) }
    }
    return { ...saved, form: withoutCheck(saved.form), ...forms.buttonCheckResult(saved.form.checks) }
  }))

  server.tool('forms_publish', `Publish a form's draft as a new version: everyone filling the form sees it (published workflows keep their pinned version). Same validation and permission checks as a save — refused with the problem when the draft has one. Clears the draft; its reviewers lose access. Audited. ${DRAFT_HELP}`, {
    form_id: z.string().describe('Form ID'),
    note: z.string().max(1000).optional().describe('What changed (stored on the version)'),
  }, async (args) => run(() => drafts.publishDesignDraft(svc(), args.form_id, { note: args.note ?? null })))

  server.tool('forms_draft_discard', `Discard a form's draft (every unpublished change; the published version is untouched, reviewers lose access). ${DRAFT_HELP}`, {
    form_id: z.string().describe('Form ID'),
  }, async (args) => run(() => drafts.discardDesignDraft(svc(), args.form_id)))

  server.tool('forms_draft_compare', `Compare a form's draft with the published version: fields added / removed / changed, rules, layout, theme, buttons, header, and readable lines. ${DRAFT_HELP}`, {
    form_id: z.string().describe('Form ID'),
  }, async (args) => run(() => drafts.compareDesignDraft(svc(), args.form_id)))

  server.tool('forms_draft_reviewers_list', `Who a form's draft is shared with (people and teams who may preview it, read only). ${DRAFT_HELP}`, {
    form_id: z.string().describe('Form ID'),
  }, async (args) => run(() => drafts.listDraftReviewers(svc(), args.form_id)))

  server.tool('forms_draft_reviewers_add', `Share a form's draft with people and teams: they may open the draft preview (/forms/<id>/draft-preview) read only, without Edit forms, and are notified. Access ends when the draft is published or discarded. ${DRAFT_HELP}`, {
    form_id: z.string().describe('Form ID'),
    reviewers: z.array(z.object({ type: z.enum(['user', 'team']), id: z.string() })).min(1).max(50).describe('People (type user, a user id) and teams (type team, a team id)'),
    note: z.string().max(1000).optional().describe('A note for them (shown in the notification)'),
  }, async (args) => run(() => drafts.addDraftReviewers(svc(), args.form_id, { principals: args.reviewers, note: args.note ?? null })))

  server.tool('forms_draft_reviewers_remove', `Stop sharing a form's draft with one reviewer (reviewer_id from forms_draft_reviewers_list, or type + principal_id). ${DRAFT_HELP}`, {
    form_id: z.string().describe('Form ID'),
    reviewer_id: z.string().optional().describe('Reviewer id'),
    type: z.enum(['user', 'team']).optional().describe('With principal_id instead of reviewer_id'),
    principal_id: z.string().optional().describe('User or team id'),
  }, async (args) => run(() => drafts.removeDraftReviewer(svc(), args.form_id, { id: args.reviewer_id, type: args.type, principal_id: args.principal_id })))

  server.tool('forms_version_restore', `Restore a form version as its draft (replacing any draft): nothing changes for others until forms_publish. ${DRAFT_HELP}`, {
    form_id: z.string().describe('Form ID'),
    version: z.number().int().describe('Version number'),
  }, async (args) => run(() => drafts.restoreFormVersionAsDraft(svc(), args.form_id, args.version)))

  server.tool('forms_wizard_create', MCP_CORE_TOOL_DESCRIPTIONS.forms_wizard_create, {
    spec: jsonObject.describe('The wizard spec: { name, description?, template?, questions [{ id, kind, label, help?, required?, options?, currency?, show_if? { question, op, value? }, score? { correct, points? } }], look? { theme, header, layout single | steps | one_at_a_time, success }, audience? { internal, who everyone | selected, role_ids, team_ids, show_in_menu, public_link, multiple_responses, opens_at?, closes_at? }, approval? { mode, stages [{ id, name, assignee { kind person, user_id } | { kind manager, fallback_user_id } | { kind team, team_id } | { kind group, group_id }, outcomes [approve, decline, changes] }], notify_requester, due_days }, results? { charts, role_ids, team_ids } }'),
    dry_run: z.boolean().optional().describe('Only validate and return the plan'),
  }, async (args) => run(async () => (args.dry_run ? wizard.planWizardForm(svc(), args.spec) : { created: true, ...(await wizard.createWizardForm(svc(), args.spec)) })))

  server.tool('forms_wizard_update', 'Update a wizard form (owner, or forms.edit): send the edited spec with the question ids (and keys) from forms_wizard_create / forms_wizard_list. New questions add table columns; existing columns and their data are never dropped; the form gets a new version and the workflow is rebuilt and published again.', {
    project_id: z.string().describe('Wizard project id'),
    spec: jsonObject.describe('The edited wizard spec (same shape as forms_wizard_create)'),
  }, async (args) => run(async () => ({ updated: true, ...(await wizard.updateWizardForm(svc(), args.project_id, args.spec)) })))

  server.tool('forms_wizard_list', 'List the acting person\'s wizard forms and drafts (spec, manifest of created ids), newest first.', {}, async () => run(async () => {
    const projects = await wizard.listWizardProjects(svc())
    return { projects, count: projects.length }
  }))

  server.tool('forms_wizard_get', 'Get one wizard form (owner, or forms.edit): its spec (questions with ids and keys, for forms_wizard_update), the manifest of created ids (form, data table, workflow, reports) and links.', {
    project_id: z.string().describe('Wizard project id'),
  }, async (args) => run(async () => ({ project: await wizard.getWizardProject(svc(), args.project_id) })))

  server.tool('forms_wizard_results', 'A wizard form\'s results: summary (total, this week, pending / approved / declined, approval rate, average quiz score), charts per question (counts, rating average, NPS) and a page of responses. The owner, the roles / teams chosen for results, or forms.edit.', {
    project_id: z.string().describe('Wizard project id'),
    search: z.string().optional().describe('Responses containing this text'),
    status: z.string().optional().describe('Only this status'),
    page: z.number().optional().describe('Page (1-based)'),
    page_size: z.number().optional().describe('Rows per page (5-100, default 25)'),
  }, async (args) => run(async () => wizard.getWizardResults(svc(), args.project_id, { search: args.search, status: args.status, page: args.page, page_size: args.page_size })))

  server.tool('forms_delete', 'Delete a reusable form and its versions. Refused (with the list of usages) while a workflow draft or an active published version still links it.', {
    form_id: z.string().describe('Form ID'),
  }, async (args) => run(() => forms.deleteForm(svc(), args.form_id)))

  server.tool('forms_duplicate', 'Copy a form (fields, layout, theme, tags) into a new form at version 1.', {
    form_id: z.string().describe('Form ID to copy'),
    name: z.string().optional().describe('Name of the copy (default "<name> (copy)")'),
  }, async (args) => run(async () => ({ created: true, form: await forms.duplicateForm(svc(), args.form_id, args.name) })))

  server.tool('forms_versions', 'List the versions of a form, newest first (number, name, author, date; no content). Use forms_version_get for one snapshot.', {
    form_id: z.string().describe('Form ID'),
    limit: z.number().optional().describe('Maximum results (default 50, hard cap 100)'),
    offset: z.number().optional().describe('Rows to skip'),
  }, async (args) => run(() => forms.listFormVersions(svc(), args.form_id, { limit: limitOf(args.limit), offset: Math.max(0, args.offset ?? 0) })))

  server.tool('forms_version_get', 'Get one immutable form version snapshot (fields, layout, theme) — what a published workflow pinned to that version shows.', {
    form_id: z.string().describe('Form ID'),
    version: z.number().int().describe('Version number'),
  }, async (args) => run(async () => ({ version: await forms.getFormVersion(svc(), args.form_id, args.version) })))

  server.tool('forms_usages', 'Where a form is used: workflow steps and start forms linking it, in drafts (follow the latest version) and active published versions (pinned version).', {
    form_id: z.string().describe('Form ID'),
    field_keys: z.array(z.string()).optional().describe('Field keys to check: also returns field_usages, the workflow steps that read them ({{form.<key>}}, task_data, field_values) — check before removing or renaming fields'),
  }, async (args) => run(async () => ({
    usages: await forms.getFormUsages(svc(), args.form_id),
    ...(args.field_keys?.length ? { field_usages: await formFieldDependents(ctx.supabase, ctx.tenantId, args.form_id, args.field_keys) } : {}),
  })))

  server.tool('forms_governance_get', 'A form\'s governance: the retention policy governing its submissions (assign with retention_policies_assign, target_type form), its legal hold and its submission count. Grants on the form: object_permissions_list with object_type form.', {
    form_id: z.string().describe('Form ID'),
  }, async (args) => run(async () => ({ governance: await getFormGovernance(svc(), args.form_id) })))

  server.tool('forms_legal_hold', 'Place or release a legal hold on a form (team.change_roles). While held, no submission or stored file of the form is purged (retention policies, Keep submissions) and the form cannot be deleted. Audited.', {
    form_id: z.string().describe('Form ID'),
    hold: z.boolean().describe('true to place the hold, false to release it'),
    reason: z.string().max(500).optional().describe('Why the form is held (case or matter reference)'),
  }, async (args) => run(async () => ({ form: await setFormLegalHold(svc(), args.form_id, { hold: args.hold, reason: args.reason ?? null }) })))

  const anonymousSettings = z.object({
    per_ip_per_minute: z.number().int().min(1).max(60).optional().describe('Submissions per visitor IP per minute (1-60, default 10)'),
    daily_cap: z.number().int().min(1).max(10000).optional().describe('Anonymous submissions per rolling 24 hours (1-10000, default 500)'),
    min_fill_seconds: z.number().int().min(0).max(120).optional().describe('Seconds between opening the page and submitting (default 3)'),
    uploads: z.boolean().optional().describe('Attachments take files from anonymous visitors (default false)'),
    max_upload_mb: z.number().int().min(1).max(4).optional().describe('Largest anonymous upload, MB (1-4, default 2)'),
    max_files: z.number().int().min(1).max(10).optional().describe('Files per anonymous submission (1-10, default 3)'),
    allow_indexing: z.boolean().optional().describe('Let search engines index the page (default false)'),
    allow_friendly_link: z.boolean().optional().describe('Also open for visitors at /form/<system_name> on the workspace address (default false; system names are guessable)'),
  })

  server.tool('forms_links', 'A form\'s links: the friendly link (https://<subdomain>.<base domain>/form/<system_name>, when the workspace has an address), the /f/<id> form page and the anonymous /p/<token> link (when live).', {
    form_id: z.string().describe('Form ID'),
  }, async (args) => run(async () => ({ links: await (await import('@/lib/services/form-links')).getFormLinks(svc(), args.form_id) })))

  server.tool('forms_system_name_check', 'Check a form system name (the friendly /form/<name> link): format (a-z, 0-9, hyphens, 3-60) and whether another form of the workspace has it. Pass form_id when renaming.', {
    system_name: z.string().describe('The name to check'),
    form_id: z.string().optional().describe('The form being renamed (omit for a new form)'),
  }, async (args) => run(async () => (await import('@/lib/services/form-links')).checkFormSystemName(svc(), args.form_id ?? null, args.system_name)))

  server.tool('forms_anonymous_get', 'A form\'s public (anonymous) link: on / off, the token and path (/p/<token>), the visitor limits, whether the workspace allows anonymous forms, and warnings — what anonymous visitors would NOT get from this form (lookups / Data tables without "Allow anonymous read", server steps without "Allow for anonymous", uploads, custom-control capabilities, {{user.*}}).', {
    form_id: z.string().describe('Form ID'),
  }, async (args) => run(async () => ({ anonymous: await (await import('@/lib/services/anonymous-forms')).getFormAnonymousAccess(svc(), args.form_id) })))

  server.tool('forms_anonymous_update', 'Turn a form\'s anonymous responses on / off and set its visitor limits (forms.edit; turning on needs the workspace\'s "Allow anonymous forms"). On: anyone with the public link can fill in and submit the form without signing in — submissions are stored with source "anonymous" and no submitter, and "Form submitted" workflows run. Off stops the link immediately. Audited.', {
    form_id: z.string().describe('Form ID'),
    enabled: z.boolean().optional().describe('Allow anonymous responses'),
    settings: anonymousSettings.optional().describe('Visitor limits (clamped to the platform limits)'),
  }, async (args) => run(async () => ({ anonymous: await (await import('@/lib/services/anonymous-forms')).setFormAnonymousAccess(svc(), args.form_id, { enabled: args.enabled, settings: args.settings }) })))

  server.tool('forms_anonymous_regenerate', 'Make a new public link for a form (forms.edit): every earlier link stops working at once. Audited.', {
    form_id: z.string().describe('Form ID'),
  }, async (args) => run(async () => ({ anonymous: await (await import('@/lib/services/anonymous-forms')).regenerateFormAnonymousToken(svc(), args.form_id) })))

  server.tool('anonymous_forms_settings_get', 'The workspace\'s "Allow anonymous forms" switch and its optional bot protection (Turnstile / hCaptcha provider and site key; never the secret).', {},
    async () => run(async () => ({ settings: await (await import('@/lib/services/anonymous-forms')).getAnonymousWorkspaceSettings(svc()) })))

  server.tool('anonymous_forms_settings_update', 'Set the workspace\'s "Allow anonymous forms" switch (off stops every public form link at once) and the optional bot protection (settings.edit). The captcha secret is write-only and stored encrypted: omit it (or "__SECRET__") to keep the stored one; captcha null turns protection off. Audited.', {
    enabled: z.boolean().optional().describe('Allow anonymous forms in this workspace'),
    captcha: z.object({
      provider: z.enum(['turnstile', 'hcaptcha']).nullable().optional(),
      site_key: z.string().max(200).nullable().optional(),
      secret: z.string().max(500).nullable().optional(),
    }).nullable().optional().describe('Bot protection; null turns it off'),
  }, async (args) => run(async () => ({ settings: await (await import('@/lib/services/anonymous-forms')).setAnonymousWorkspaceSettings(svc(), { enabled: args.enabled, captcha: args.captcha }) })))

  server.tool('forms_submit', 'Submit a reusable form as the caller (forms.submit). Values are validated like a task form (types, required, rules, people, lookup values against their source); the button\'s start-workflow actions run (queued, attributed to the caller) and "Form submitted" triggers fire. Returns the submission, the effects the button shows and the started runs. Pass the same idempotency_key to retry safely.', {
    form_id: z.string().describe('Form ID'),
    values: jsonObject.optional().describe('Field values keyed by field key (forms_get → fields)'),
    button_id: z.string().optional().describe('Button pressed (default: the first submitting button)'),
    idempotency_key: z.string().optional().describe('8-100 characters; a repeat returns the first submission'),
    params: jsonObject.optional().describe('The form\'s parameters by name ({{param.<name>}}), like a link\'s ?name=value: untrusted, re-validated against the form\'s declarations (layout.params)'),
    variables: jsonObject.optional().describe('The form\'s variables by name ({{var.<name>}}): declared names only (layout.variables), typed and size-bounded'),
  }, async (args) => run(async () => {
    const { submitForm } = await import('@/lib/services/form-submissions')
    return submitForm(svc(), args.form_id, { values: args.values, button_id: args.button_id, idempotency_key: args.idempotency_key, params: args.params, variables: args.variables }, { source: 'api' })
  }))

  server.tool('forms_data_event', 'Map to data event — where a form\'s data goes when it is submitted (forms.edit). Without `plan`: the form\'s data events (rule steps that write a data table / call an API reference / start a workflow, bar buttons that start workflows, a saving data binding or target, workflows whose Form submitted trigger names it) and its sources (the form, each repeating section / List with their fields). With `plan` { destination: direct | workflow, steps: [{ id: "step_1", target { kind: table | reference, id, name }, source ("" = once for the form, else a repeating section / List key = once per item), map { <column or input>: { kind: field, key } | { kind: parent, step, path? } (an earlier step\'s new id; path row_id default, row.<column> for a lookup) | { kind: text, value } }, id_path? (reference: response path of the new id) }], open_access? (direct), workflow_name? }: direct → the After submit rule (server_steps: its writes run on the server once a submission is accepted) and variables to append to layout.rules / layout.variables (forms_draft_save); workflow → the draft workflow it would create (outline, validation errors, wiring warnings). Nothing is stored; create the workflow with forms_data_event_create_workflow.', {
    form_id: z.string().describe('Form ID'),
    plan: jsonObject.optional().describe('The plan (see the description); omit to get the data events and sources'),
    new_tables: z.array(jsonObject).optional().describe('workflow: tables to create first from the form structure [{ source, name, columns [{ key, name, type text|longtext|number|date|datetime|boolean|select|multiselect|file, options? }] }]; steps name them target.id "new:<source>" ("new:form" for the form) with new_table: true'),
  }, async (args) => run(async () => {
    const svcMod = await import('@/lib/services/form-data-event')
    if (!args.plan) return svcMod.getDataEventStatus(svc(), args.form_id)
    if ((args.plan as { destination?: string }).destination === 'workflow') return svcMod.planDataEventWorkflow(svc(), { form_id: args.form_id, plan: args.plan, new_tables: args.new_tables })
    return svcMod.planDataEventRule(svc(), { form_id: args.form_id, plan: args.plan })
  }))

  server.tool('forms_data_event_create_workflow', 'Map to data event → Send to a workflow: create a DRAFT workflow started by the form\'s Form submitted trigger, with an insert / API step per plan step and a loop per repeating section / List (child rows linked to the parent\'s new id), after creating any new_tables (data.create). Refused while the plan has errors or the workflow would not validate cleanly (no wiring warnings). Needs forms.edit and workflows.create; publish it with workflows_publish (workflows.activate). Same plan shape as forms_data_event (destination workflow).', {
    form_id: z.string().describe('Form ID'),
    plan: jsonObject.describe('The plan (forms_data_event)'),
    new_tables: z.array(jsonObject).optional().describe('Tables to create first (forms_data_event)'),
  }, async (args) => run(async () => {
    const { createDataEventWorkflow } = await import('@/lib/services/form-data-event')
    return createDataEventWorkflow(svc(), { form_id: args.form_id, plan: { ...args.plan, destination: 'workflow' }, new_tables: args.new_tables })
  }))

  server.tool('forms_submissions_list', 'List submissions of a form, newest first (values, button, outcome, submitter, source standalone / api / task, and `submission`: the metadata workflows see as {{submission.*}} — id, reference, submitted_at, submitted_by { id, name, email }, form { id, name, version }, source page / run_dialog / api / task). Everyone sees their own; forms.edit sees all.', {
    form_id: z.string().describe('Form ID'),
    submitted_by: z.string().optional().describe('Only this submitter (user id)'),
    source: z.enum(['standalone', 'task', 'api', 'anonymous']).optional().describe('Where it was submitted (anonymous: a public form link)'),
    since: z.string().optional().describe('ISO 8601: submitted at or after'),
    limit: z.number().optional().describe('Maximum results (default 50, hard cap 100)'),
    offset: z.number().optional().describe('Rows to skip'),
  }, async (args) => run(async () => {
    const { listFormSubmissions } = await import('@/lib/services/form-submissions')
    const { submissions, total } = await listFormSubmissions(svc(), { form_id: args.form_id, submitted_by: args.submitted_by, source: args.source, since: args.since }, { limit: limitOf(args.limit), offset: Math.max(0, args.offset ?? 0) })
    return { submissions, count: submissions.length, total }
  }))

  server.tool('forms_submission_get', 'Get one form submission (values, button, outcome, the runs its button started, and the `submission` metadata: reference, submitted_by { id, name, email }, form version, source).', {
    submission_id: z.string().describe('Submission ID'),
  }, async (args) => run(async () => {
    const { getFormSubmission } = await import('@/lib/services/form-submissions')
    return { submission: await getFormSubmission(svc(), args.submission_id) }
  }))

  server.tool('forms_lookup', 'Suggestions for an Autocomplete / lookup field of a reusable form (before forms_submit). Runs only the lookup stored on the form; returns items { value, label, description?, fields }.', {
    form_id: z.string().describe('Form ID'),
    field_key: z.string().describe('Key of the lookup field'),
    query: z.string().optional().describe('Search text'),
    values: jsonObject.optional().describe('The form\'s current values, for {{task_data.<key>}} placeholders in filters / inputs'),
    params: jsonObject.optional().describe('The form\'s parameters by name ({{param.<name>}}), like a link\'s ?name=value: untrusted, re-validated against the form\'s declarations (layout.params)'),
    variables: jsonObject.optional().describe('The form\'s variables by name ({{var.<name>}}): declared names only (layout.variables), typed and size-bounded'),
  }, async (args) => run(async () => {
    const { lookupFormField } = await import('@/lib/services/form-lookup')
    return lookupFormField(svc(), args.form_id, { field_key: args.field_key, query: args.query, values: args.values, params: args.params, variables: args.variables })
  }))

  server.tool('forms_data_table', 'Rows of a Data table field of a reusable form (field type "data_table"): search, column filters (only filterable columns), sort (only sortable columns) and paging run on the server against the source stored on the form; the author\'s base filter always applies and only the selected columns are returned. Returns { rows [{ key, values }], total, page, page_size, applied_locally? }. Select rows by passing them (with their key column) as values.<field_key>; an editable table takes a change set { added, updated [{ key, after }], deleted [{ key }] }.', {
    form_id: z.string().describe('Form ID'),
    field_key: z.string().describe('Key of the Data table field'),
    query: jsonObject.optional().describe('{ search?, filters? [{ column, operator, value }], sort? [{ column, direction }], page?, page_size? }'),
    values: jsonObject.optional().describe('The form\'s current values, for {{form.<key>}} in the base filter / API inputs'),
    params: jsonObject.optional().describe('The form\'s parameters by name ({{param.<name>}}), like a link\'s ?name=value: untrusted, re-validated against the form\'s declarations (layout.params)'),
    variables: jsonObject.optional().describe('The form\'s variables by name ({{var.<name>}}): declared names only (layout.variables), typed and size-bounded'),
  }, async (args) => run(async () => {
    const { queryDataTable } = await import('@/lib/services/form-data-table')
    return queryDataTable(svc(), { form_id: args.form_id }, { field_key: args.field_key, query: args.query, values: args.values, params: args.params, variables: args.variables })
  }))

  server.tool('forms_check_accessibility', 'Check a reusable form against WCAG 2.2 AA: score (0-100, 100 = no findings), findings (severity, WCAG success criteria, field, message, how to fix, and a fix patch where one is safe: add label, apply autocomplete, add error message, auto-fix theme contrast, alt text), passed rules and the workspace policy (off / warn / block below min_score). Pass `definition` to check unsaved changes; apply fixes with forms_update.', {
    form_id: z.string().describe('Form ID'),
    definition: jsonObject.nullable().optional().describe('Unsaved definition to check instead of the latest version: { fields, layout?, theme?, buttons?, header? }'),
  }, async (args) => run(async () => {
    const { checkFormAccessibilityFor } = await import('@/lib/services/form-accessibility')
    return checkFormAccessibilityFor(svc(), args.form_id, { definition: args.definition ?? null })
  }))

  server.tool('forms_data_source', 'Describe a reusable form\'s data source (data binding): kind (none, table, reference, target = an extension\'s records such as a SharePoint list), its fields (key, label, type, the form field types that can hold each, required, read-only, choices, lookup, group, new columns), the current mapping (form field → source field) and what it loads / saves (references are read only). To bind fields, add { <field key>: <source key> } to layout.data_binding.fields with forms_update (fields typed per fieldTypes); extension targets map through their own connection. Pass `definition` to describe unsaved changes.', {
    form_id: z.string().describe('Form ID'),
    definition: jsonObject.nullable().optional().describe('Unsaved definition to describe instead of the latest version: { fields, layout? }'),
  }, async (args) => run(async () => {
    const { describeSavedFormSource } = await import('@/lib/services/form-sources')
    return describeSavedFormSource(svc(), args.form_id, { definition: args.definition ?? null })
  }))

  server.tool('form_themes_list', 'List saved form themes (reusable mini themes a form references with { source: "saved", theme_id }).', {
    search: z.string().optional().describe('Name contains'),
    limit: z.number().optional().describe('Maximum results (default 50, hard cap 100)'),
    offset: z.number().optional().describe('Rows to skip'),
  }, async (args) => run(async () => {
    const { form_themes: rows, total } = await forms.listFormThemes(svc(), { search: args.search }, { limit: limitOf(args.limit), offset: Math.max(0, args.offset ?? 0) })
    return { form_themes: rows, count: rows.length, total }
  }))

  server.tool('form_themes_get', 'Get a saved form theme with its overrides.', {
    form_theme_id: z.string().describe('Form theme ID'),
  }, async (args) => run(async () => ({ form_theme: await forms.getFormTheme(svc(), args.form_theme_id) })))

  server.tool('form_themes_create', 'Create a saved form theme: overrides on top of the workspace theme. A theme whose text/background contrast is below 3:1 is refused.', {
    name: z.string().describe('Theme name (1-120 characters)'),
    description: z.string().optional().describe('Optional description'),
    overrides: jsonObject.describe(OVERRIDES_HELP),
  }, async (args) => run(async () => ({ created: true, form_theme: await forms.createFormTheme(svc(), args) })))

  server.tool('form_themes_update', 'Update a saved form theme. Forms and steps using it pick the change up for new tasks.', {
    form_theme_id: z.string().describe('Form theme ID'),
    name: z.string().optional().describe('New name'),
    description: z.string().nullable().optional().describe('New description (null clears it)'),
    overrides: jsonObject.optional().describe(OVERRIDES_HELP),
  }, async (args) => run(async () => {
    const { form_theme_id: id, ...input } = args
    return { updated: true, form_theme: await forms.updateFormTheme(svc(), id, input) }
  }))

  server.tool('form_themes_delete', 'Delete a saved form theme. Refused while a form or a workflow step uses it.', {
    form_theme_id: z.string().describe('Form theme ID'),
  }, async (args) => run(() => forms.deleteFormTheme(svc(), args.form_theme_id)))
}
