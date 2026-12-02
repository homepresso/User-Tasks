"use client"

import { useState } from 'react'
import { Input, type InputProps } from '@/components/ui/input'
import { listCellText, listCellValue } from '@/lib/forms/date-input'

/** A multi-select column's cell edited as text ("a, b" ↔ ["a", "b"]); the typed text is kept while editing. */
export function ListTextInput({ value, onChange, ...rest }: Omit<InputProps, 'value' | 'onChange'> & { value: unknown; onChange: (next: string[]) => void }) {
  const [text, setText] = useState(() => listCellText(value))
  return <Input {...rest} value={text} onChange={(e) => { setText(e.target.value); onChange(listCellValue(e.target.value)) }} />
}
