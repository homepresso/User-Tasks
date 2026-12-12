import type { CSSProperties } from 'react'
import type { NavArtKind } from '@/lib/site-copy'

/**
 * Small CSS and SVG drawings of each product area, for the Platform mega
 * menu's tiles and the phone menu. Decorative (aria-hidden), no images and no
 * JavaScript. They animate only while their link is hovered or focused, and
 * never under reduced motion (nav.css).
 */
export function NavArt({ kind, className = '' }: { kind: NavArtKind; className?: string }) {
  return (
    <div aria-hidden="true" className={`s-art s-art-${kind} ${className}`}>
      {kind === 'workflows' && <WorkflowsArt />}
      {kind === 'forms' && <FormsArt />}
      {kind === 'tasks' && <TasksArt />}
      {kind === 'agents' && <AgentArt />}
      {kind === 'data' && <DataArt />}
      {kind === 'integrations' && <IntegrationsArt />}
    </div>
  )
}

const tone = (name: 'amber' | 'ink' | 'coral' | 'violet' | 'slate') => ({ '--c': `var(--s-art-${name})` }) as CSSProperties

function WorkflowsArt() {
  return (
    <svg viewBox="0 0 160 90">
      <path className="na-edge" d="M30 45 H62" />
      <path className="na-edge" d="M88 45 C100 45 100 22 112 22 H122" style={{ animationDelay: '0.35s' }} />
      <path className="na-edge" d="M88 45 C100 45 100 68 112 68 H122" style={{ animationDelay: '0.35s' }} />
      <rect className="na-node" x="8" y="35" width="24" height="20" rx="5" style={tone('ink')} />
      <rect className="na-node na-node-2" x="62" y="33" width="26" height="24" rx="5" style={tone('amber')} />
      <rect className="na-node na-node-3" x="122" y="12" width="28" height="20" rx="5" style={tone('coral')} />
      <rect className="na-node na-node-3" x="122" y="58" width="28" height="20" rx="5" style={tone('violet')} />
    </svg>
  )
}

function FormsArt() {
  return (
    <div className="na-form">
      <span className="na-label" style={{ width: '34%' }} />
      <span className="na-input" />
      <div className="na-row">
        <div><span className="na-label" style={{ width: '60%' }} /><span className="na-input" /></div>
        <div><span className="na-label" style={{ width: '40%' }} /><span className="na-input" /></div>
      </div>
      <div className="na-list"><span /><span /><span className="na-list-new" /></div>
    </div>
  )
}

function TasksArt() {
  return (
    <div className="na-tasks">
      {[0, 1, 2].map((index) => (
        <div key={index} className={`na-task${index === 0 ? ' na-task-new' : ''}`}>
          <span className="na-check" />
          <span className="na-line" style={{ width: `${70 - index * 14}%` }} />
          <span className="na-chip" />
        </div>
      ))}
    </div>
  )
}

function AgentArt() {
  return (
    <div className="na-agent">
      <span className="na-bubble na-bubble-me" />
      <span className="na-bubble na-bubble-ai"><i /><i /><i /></span>
      <span className="na-card"><b /><b /><b /></span>
    </div>
  )
}

function DataArt() {
  return (
    <div className="na-data">
      {[46, 72, 38, 88, 60, 96].map((height, index) => (
        <span key={index} style={{ '--h': `${height}%`, animationDelay: `${index * 0.08}s` } as CSSProperties} />
      ))}
    </div>
  )
}

const SATELLITES: Array<[number, number, Parameters<typeof tone>[0]]> = [[24, 18, 'ink'], [24, 72, 'coral'], [136, 18, 'violet'], [136, 72, 'amber'], [80, 8, 'slate']]

function IntegrationsArt() {
  return (
    <svg viewBox="0 0 160 90">
      {SATELLITES.map(([x, y], index) => <path key={index} className="na-wire" d={`M80 45 L${x} ${y}`} style={{ animationDelay: `${index * 0.18}s` }} />)}
      {SATELLITES.map(([x, y, c], index) => <circle key={index} className="na-sat" cx={x} cy={y} r="7" style={tone(c)} />)}
      <rect className="na-hub" x="64" y="31" width="32" height="28" rx="8" />
    </svg>
  )
}
