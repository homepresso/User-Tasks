'use client'

import * as RadixDialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { forwardRef, type ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { IconButton } from './icon-button'

/**
 * Dialog (§3.12) on Radix: focus trap, Esc, focus return.
 *
 *   <Dialog open={open} onOpenChange={setOpen}>
 *     <DialogContent size="md" title="Rename form" description="…">
 *       <DialogBody>…</DialogBody>
 *       <DialogFooter><Button variant="secondary">Cancel</Button><Button>Save</Button></DialogFooter>
 *     </DialogContent>
 *   </Dialog>
 *
 * Footer buttons right-aligned: secondary, then primary. Destructive buttons
 * carry the verb ("Delete form").
 */
export const Dialog = RadixDialog.Root
export const DialogTrigger = RadixDialog.Trigger
export const DialogClose = RadixDialog.Close

/**
 * sm / md: confirms, renames, single-field prompts, simple pickers.
 * lg / xl: short forms and previews.
 * wide: configuration screens (builders, wizards, test dialogs, import and
 * setup flows) — the screen's width less a 24px margin (at most 1800px), as
 * tall as its content up to the screen less 24px, the body scrolling and the
 * footer always in view. Lay its content out in columns; cap single inputs.
 * full: the whole screen, fixed height (editors).
 */
export type DialogSize = 'sm' | 'md' | 'lg' | 'xl' | 'wide' | 'full'

const WIDTH: Record<DialogSize, string> = {
  sm: 'w-[min(400px,calc(100vw-32px))]',
  md: 'w-[min(560px,calc(100vw-32px))]',
  lg: 'w-[min(720px,calc(100vw-32px))]',
  xl: 'w-[min(960px,calc(100vw-32px))]',
  wide: 'w-[min(1800px,calc(100vw-48px))] [--ds-field-max:40rem]',
  full: 'h-[calc(100vh-48px)] w-[calc(100vw-48px)]',
}

export const overlayClass = 'ds-overlay fixed inset-0 z-50 bg-[color:var(--theme-overlay)] backdrop-blur-[2px]'

export interface DialogContentProps extends Omit<React.ComponentPropsWithoutRef<typeof RadixDialog.Content>, 'title'> {
  size?: DialogSize
  title?: ReactNode
  description?: ReactNode
  /** Hide the visible header but keep the accessible title (pass `title` anyway). */
  hideHeader?: boolean
  /** Close button in the header (default true). */
  showClose?: boolean
}

/**
 * Initial focus: the first form field (or an element marked autofocus /
 * data-autofocus), not the header's × — Radix's default is the first
 * tabbable element, which put keyboard users on Close and sent typing
 * nowhere. Dialogs without a field keep Radix's default.
 */
export function focusFirstField(e: Event) {
  const root = e.target as HTMLElement | null
  if (!root?.querySelector) return
  const field = root.querySelector<HTMLElement>(FIRST_FIELD)
  if (!field) return
  e.preventDefault()
  field.focus()
}
export const FIRST_FIELD = '[autofocus], [data-autofocus], input:not([type="hidden"]):not([disabled]):not([readonly]), textarea:not([disabled]):not([readonly]), select:not([disabled])'

export const DialogContent = forwardRef<HTMLDivElement, DialogContentProps>(
  ({ size = 'md', title, description, hideHeader = false, showClose = true, className, children, ...props }, ref) => (
    <RadixDialog.Portal>
      <RadixDialog.Overlay className={overlayClass} />
      <RadixDialog.Content
        ref={ref}
        className={cn(
          'ds-dialog ds-dialog-sheet fixed left-1/2 top-1/2 z-50 flex max-h-[calc(100vh-48px)] [transform:translate(-50%,-50%)] flex-col overflow-hidden',
          'rounded-xl bg-elevated text-fg shadow-elev-3 outline-none',
          WIDTH[size],
          // Phones (< sm): a bottom sheet, full width, clear of the home indicator.
          'max-sm:inset-x-0 max-sm:bottom-0 max-sm:left-0 max-sm:top-auto max-sm:w-full max-sm:max-w-none max-sm:[transform:none] max-sm:max-h-[calc(100dvh-24px)] max-sm:rounded-b-none max-sm:pb-[env(safe-area-inset-bottom)]',
          size === 'full' && 'max-sm:h-[calc(100dvh-24px)]',
          className,
        )}
        {...(description == null ? { 'aria-describedby': undefined } : {})}
        onOpenAutoFocus={focusFirstField}
        {...props}
      >
        {/* No visible header: a slim top-right bar for the Agent button, collapsed (empty) unless the Agent is hosted here. */}
        {(title == null || hideHeader) && <DialogAgentSlot bar />}
        {title != null && (hideHeader ? (
          <RadixDialog.Title className="sr-only">{title}</RadixDialog.Title>
        ) : (
          <DialogHeader title={title} description={description} showClose={showClose} />
        ))}
        {children}
      </RadixDialog.Content>
    </RadixDialog.Portal>
  ),
)
DialogContent.displayName = 'DialogContent'

export function DialogHeader({ title, description, showClose = true, className }: { title: ReactNode; description?: ReactNode; showClose?: boolean; className?: string }) {
  return (
    <div className={cn('flex shrink-0 items-start gap-3 px-6 pt-5 max-sm:px-4 max-sm:pt-4', className)}>
      <div className="min-w-0 flex-1">
        <RadixDialog.Title className="text-base font-semibold text-fg">{title}</RadixDialog.Title>
        {description != null && <RadixDialog.Description className="mt-1 text-ui text-fg-muted">{description}</RadixDialog.Description>}
      </div>
      <DialogAgentSlot />
      {showClose && (
        <RadixDialog.Close asChild>
          <IconButton label="Close" icon={<X />} size="sm" className="-mr-2 -mt-1" noTooltip />
        </RadixDialog.Close>
      )}
    </div>
  )
}

/**
 * Where the Agent's icon button goes in a pop-up (AssistantHost portals it
 * here when this dialog hosts the Agent): in the header row, left of the
 * close button. Empty, it takes no space (`empty:hidden`). Custom dialog
 * headers render one too; `bar` is a slim right-aligned row of its own for
 * dialogs without a visible header.
 */
export function DialogAgentSlot({ bar = false, className }: { bar?: boolean; className?: string }) {
  return (
    <span
      data-agent-header-slot={bar ? 'bar' : ''}
      className={cn(bar ? 'flex shrink-0 justify-end px-3 pt-2 empty:hidden' : 'inline-flex shrink-0 items-center -mt-1 empty:hidden', className)}
    />
  )
}

/** Scrolling body: 16px 24px. */
export function DialogBody({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn('min-h-0 flex-1 overflow-y-auto px-6 py-4 text-sm text-fg max-sm:px-4', className)} {...props} />
}

/** Footer: right-aligned actions over a subtle hairline. */
export function DialogFooter({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div data-agent-bar="" className={cn('flex shrink-0 flex-wrap items-center justify-end gap-2 border-t border-border-subtle px-6 py-4 max-sm:px-4', className)} {...props} />
}

export const DialogTitle = RadixDialog.Title
export const DialogDescription = RadixDialog.Description
