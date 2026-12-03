/** "How it searched": the agent's tool calls, in a <details> that starts collapsed */
import type { TraceEntry } from '../api/types'
import { TraceRow } from './TraceRow'

interface TraceListProps {
  trace: TraceEntry[]
  /** Whether it is open, when the page keeps track (to bring it back open on Back) */
  open?: boolean
  onToggle?: (open: boolean) => void
}

export function TraceList({ trace, open, onToggle }: TraceListProps) {
  return (
    <details className="trace" open={open} onToggle={(event) => onToggle?.(event.currentTarget.open)}>
      <summary>How it searched</summary>
      <ol>
        {trace.map((entry, i) => (
          <TraceRow key={i} entry={entry} />
        ))}
      </ol>
    </details>
  )
}
