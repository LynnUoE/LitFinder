/**
 * One tool call the agent made: its step, the exact call, and what came back. Shared by the
 * finished answer's "How it searched" list and the live timeline.
 */
import type { TraceEntry } from '../api/types'
import { describeArgs, formatNumber } from '../lib/format'

export function TraceRow({ entry }: { entry: TraceEntry }) {
  const failed = String(entry.result).startsWith('error')
  return (
    <li className={failed ? 'error' : undefined}>
      <span className="step-no">Step {entry.step}</span>
      <span>
        <code>
          {entry.tool}({describeArgs(entry.arguments)})
        </code>
        <span className="result">
          → {entry.result} · {formatNumber(entry.duration_ms)} ms
        </span>
      </span>
    </li>
  )
}
