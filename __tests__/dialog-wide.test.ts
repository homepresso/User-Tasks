/**
 * The wide dialog (configuration screens use the screen's width) and the
 * field width cap that keeps single inputs readable inside it.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

describe('wide dialog', () => {
  const dialog = read('components/ui/dialog.tsx')

  it('is the screen width less 24px a side, at most 1800px, and caps single fields at 40rem', () => {
    expect(dialog).toMatch(/wide: 'w-\[min\(1800px,calc\(100vw-48px\)\)\] \[--ds-field-max:40rem\]'/)
  })

  it('grows with its content up to the screen height (no fixed height), phones keep the bottom sheet', () => {
    expect(dialog).toMatch(/max-h-\[calc\(100vh-48px\)\]/)
    expect(dialog).toMatch(/max-sm:w-full/)
    expect(dialog).not.toMatch(/wide: '[^']*\bh-\[/)
  })

  it('Input and Select stop at --ds-field-max on their outermost element', () => {
    const input = read('components/ui/input.tsx')
    expect(input).toMatch(/fieldMaxClass = "max-w-\[var\(--ds-field-max,none\)\]"/)
    expect(input).toMatch(/relative flex w-full items-center", fieldMaxClass, wrapperClassName/)
    expect(read('components/ui/select.tsx')).toMatch(/relative inline-flex w-full", fieldMaxClass, wrapperClassName/)
  })

  it.each([
    ['components/integrations/new-reference-wizard.tsx', 'title="New reference"'],
    ['components/integrations/objects-panel.tsx', 'title={editing ?'],
    ['components/integrations/integrations-view.tsx', 'title={`Test “${displayReferenceName(ref)}”`}'],
    ['components/apps/rules-builder.tsx', 'title="App rules"'],
    ['components/integrations/custom-reference/custom-reference-builder.tsx', 'size="wide"'],
  ])('%s uses it', (file, marker) => {
    const src = read(file)
    const at = src.indexOf(marker)
    expect(at).toBeGreaterThan(-1)
    expect(src.slice(Math.max(0, at - 200), at + 200)).toMatch(/size="wide"/)
  })
})

describe('settings column', () => {
  it('has no width cap of its own; single fields stop at 48rem', () => {
    const frame = read('components/settings/settings-frame.tsx')
    expect(frame).not.toMatch(/max-w-\[720px\]|NARROW/)
    expect(frame).toMatch(/min-w-0 flex-1 \[--ds-field-max:48rem\]/)
  })
})
