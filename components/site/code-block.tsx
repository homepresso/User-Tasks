import { CopyButton } from '@/components/docs/copy-button'

/** A code well with a label and a copy button. Shell lines get a muted prompt that is not copied. */
export function CodeBlock({ code, label = 'Terminal', prompt = true }: { code: string; label?: string; prompt?: boolean }) {
  const lines = code.split('\n')
  return (
    <div className="s-code">
      <div className="s-code-head"><span>{label}</span><CopyButton text={code} /></div>
      <pre tabIndex={0}><code>{lines.map((line, index) => <span key={index}>{prompt && <span className="s-code-prompt">$ </span>}{line}{index < lines.length - 1 ? '\n' : ''}</span>)}</code></pre>
    </div>
  )
}
