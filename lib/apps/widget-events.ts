/**
 * Which rule triggers each widget raises (F6): the one source for the Rules
 * dialog's widget pickers, rule checks (ruleProblems), apps_rule_types /
 * apps_widget_types and the registry test that each listed widget's
 * component really raises it (__tests__/apps-widget-events.test.ts). No
 * imports, so lib/apps/rules.ts can use it without an import cycle.
 *
 * Not listed = raises nothing.
 *
 * NAMED_ONLY widgets (F6 wave 3) raise their click only for rules that name
 * the widget: some open something themselves (a task, a submission, a run)
 * and keep doing so unless a rule names them; the rest were not clickable
 * before, so an existing "any widget" rule doesn't start firing on them.
 */
export const WIDGET_EVENTS = ['button_click', 'row_click', 'card_click', 'segment_click', 'tab_changed', 'form_submitted', 'row_action', 'reply_sent', 'component_event'] as const
export type WidgetEvent = (typeof WIDGET_EVENTS)[number]

export const WIDGET_EVENTS_BY_TYPE: Readonly<Record<string, readonly WidgetEvent[]>> = {
  actions: ['button_click'],
  // F6 wave 3 (rules that name the widget only — NAMED_ONLY).
  table_view: ['row_click'],
  recent: ['row_click'],
  task_list: ['row_click'],
  overdue_list: ['row_click'],
  my_submissions: ['row_click'],
  recent_failures: ['row_click'],
  bottleneck: ['row_click'],
  people_directory: ['row_click'],
  org_chart: ['row_click'],
  sla: ['segment_click'],
  goal: ['segment_click'],
  gauge: ['segment_click'],
  heatmap: ['segment_click'],
  tiles: ['button_click'],
  kanban: ['card_click'],
  team_workload: ['row_click'],
  sla_breakdown: ['row_click'],
  run_status: ['row_click'],
  data_grid: ['row_click', 'row_action'],
  card_view: ['card_click', 'row_action'],
  filtered_list: ['row_click'],
  pivot: ['row_click'],
  metric: ['segment_click'],
  kpi: ['segment_click'],
  chart: ['segment_click'],
  team_members: ['row_click'],
  tabs: ['tab_changed'],
  form_embed: ['form_submitted'],
  // Its reply box (conversation.reply): Send is index 0, extra actions 1–3.
  conversation: ['reply_sent'],
  // A declared event of the component (ut-event), through the validated bridge.
  custom_component: ['component_event'],
}

/** Widgets whose clicks reach only rules that name them (F6 wave 3). */
export const NAMED_ONLY: ReadonlySet<string> = new Set(['table_view', 'recent', 'task_list', 'overdue_list', 'my_submissions', 'recent_failures', 'bottleneck', 'people_directory', 'org_chart', 'sla', 'goal', 'gauge', 'heatmap'])

/**
 * What a click carries besides value / row / card, per widget (F6; the
 * Rules dialog's event hints and form-parameter keys, apps_rule_types).
 */
export const CLICK_DATA: Readonly<Record<string, readonly string[]>> = {
  data_grid: ['label', 'column', 'cell'], table_view: ['label', 'column', 'cell'], filtered_list: ['label'], card_view: ['label'], kanban: ['label'],
  recent: ['label'], task_list: ['label'], overdue_list: ['label'], my_submissions: ['label'], recent_failures: ['label'],
  bottleneck: ['label', 'count'], team_workload: ['label', 'count', 'overdue'], team_members: ['label', 'count'], people_directory: ['label'], org_chart: ['label', 'relation'],
  sla_breakdown: ['label', 'count', 'on_track', 'at_risk', 'breached'], run_status: ['label', 'count'], pivot: ['label', 'row_key', 'column_key', 'column', 'cell', 'count'],
  chart: ['label', 'key', 'count', 'series', 'series_label', 'group_by', 'interval', 'value_label'], metric: ['label', 'count'], kpi: ['label', 'count', 'change_pct', 'target'],
  sla: ['label', 'count'], goal: ['label', 'count', 'target', 'pct'], gauge: ['label', 'count', 'tone', 'min', 'max'], heatmap: ['label', 'row_key', 'column_key', 'day', 'hour', 'count'],
}

/** The widget types that raise `trigger`. */
export function widgetsRaising(trigger: string): string[] {
  return Object.entries(WIDGET_EVENTS_BY_TYPE).filter(([, events]) => (events as readonly string[]).includes(trigger)).map(([type]) => type)
}
