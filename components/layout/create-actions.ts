import { BarChart3, ClipboardPen, Database, FileText, Palette, Paintbrush, SquareCheck, Workflow, type LucideIcon } from 'lucide-react'
import type { Permission } from '@/lib/permissions'
import { NEW_FORM_HREF } from '@/lib/forms/designer-links'

/**
 * "Create" destinations shared by the top bar's "+ New" menu and the ⌘K
 * palette's Actions group. List pages open their create flow on `?new=1`
 * (the page owns the dialog; without support it simply lands on the list).
 */
export interface CreateAction {
  id: 'task' | 'workflow' | 'form' | 'form_wizard' | 'table' | 'report' | 'theme' | 'form_theme'
  /** Menu label ("Workflow"). */
  label: string
  /** Palette label ("Create workflow"). */
  paletteLabel: string
  keywords: string
  href: string
  icon: LucideIcon
  requires: Permission
}

export const CREATE_ACTIONS: readonly CreateAction[] = [
  { id: 'task', label: 'Task', paletteLabel: 'Create task', keywords: 'new task add todo', href: '/tasks/new', icon: SquareCheck, requires: 'tasks.create' },
  { id: 'workflow', label: 'Workflow', paletteLabel: 'Create workflow', keywords: 'new workflow automation process flow', href: '/automations?new=1', icon: Workflow, requires: 'workflows.create' },
  { id: 'form_wizard', label: 'Form with the wizard', paletteLabel: 'Build a form with the wizard', keywords: 'new form wizard survey questionnaire quiz registration feedback request approval', href: '/forms/wizard/new', icon: ClipboardPen, requires: 'forms.wizard' },
  { id: 'form', label: 'Form', paletteLabel: 'Create form', keywords: 'new form', href: NEW_FORM_HREF, icon: FileText, requires: 'forms.edit' },
  { id: 'table', label: 'Data table', paletteLabel: 'Create data table', keywords: 'new data table records', href: '/data?new=1', icon: Database, requires: 'data.create' },
  { id: 'report', label: 'Report', paletteLabel: 'Create report', keywords: 'new report chart dashboard builder', href: '/reports/builder', icon: BarChart3, requires: 'reports.create' },
  // B2: the workspace theme designer opens "New theme…" on ?new=1; the Forms library's Themes tab its editor on ?new_theme=1.
  { id: 'theme', label: 'Theme', paletteLabel: 'Create theme', keywords: 'new theme brand colours colors fonts workspace look', href: '/settings/theme?new=1', icon: Palette, requires: 'settings.edit' },
  { id: 'form_theme', label: 'Form theme', paletteLabel: 'Create form theme', keywords: 'new form theme style colours colors', href: '/automations/forms?tab=themes&new_theme=1', icon: Paintbrush, requires: 'forms.edit' },
]
