/** Regression fixture: the Agent-built "Expense claim" form whose "Add expense" button did nothing (Nov 2026). */
/** The beta user's form, fields exactly as the Agent laid them out (no rules). */
export const EXPENSE_CLAIM_FIELDS = [
  { key: 'lines_date', label: 'Date', type: 'date' },
  { key: 'lines_category', label: 'Category', type: 'lookup', lookup: { source: 'table', table_id: '00000000-0000-4000-8000-000000000001', search_columns: ['name'], display_columns: ['name'], value_column: 'name' } },
  { key: 'lines_description', label: 'Description', type: 'text' },
  { key: 'lines_amount', label: 'Amount', type: 'currency', currency: 'USD' },
  { key: 'add_item', label: 'Add expense', type: 'button', button: { actions: [], icon: 'plus', style: 'primary' } },
  { key: 'lines', label: 'Expense lines', type: 'list', required: true, list: { columns: [
    { key: 'date', label: 'Date', type: 'date', required: true },
    { key: 'category', label: 'Category', type: 'lookup', required: true, lookup: { source: 'table', table_id: '00000000-0000-4000-8000-000000000001', search_columns: ['name'], display_columns: ['name'], value_column: 'name' } },
    { key: 'description', label: 'Description', type: 'text' },
    { key: 'amount', label: 'Amount', type: 'currency', currency: 'USD', required: true },
  ], totals: [{ column: 'amount', fn: 'sum' }] } },
]
