/**
 * The agent's answer above its papers: the summary, what the run used, and how it searched.
 */
import type { Ref } from 'react'
import type { AgentInfo } from '../api/types'
import { formatNumber, plural } from '../lib/format'
import { Icon } from './Icon'
import { TraceList } from './TraceList'

interface AgentCardProps {
  summary: string
  agent: AgentInfo
  /** The heading, so the page can move focus to it when the answer arrives */
  headingRef?: Ref<HTMLHeadingElement>
  /** Whether "How it searched" is open, when the page keeps track */
  traceOpen?: boolean
  onTraceToggle?: (open: boolean) => void
}

export function AgentCard({ summary, agent, headingRef, traceOpen, onTraceToggle }: AgentCardProps) {
  // Older or partial bodies may lack these; show zeros rather than fail
  const trace = agent.trace || []
  const usage = agent.usage || { prompt_tokens: 0, completion_tokens: 0, llm_calls: 0 }
  return (
    <div className="agent-card">
      <h2 ref={headingRef} tabIndex={headingRef ? -1 : undefined}>
        <Icon name="fas fa-wand-magic-sparkles" /> What the agent found
      </h2>
      <p className="agent-summary">{summary}</p>
      <div className="agent-stats">
        <span>
          <Icon name="fas fa-screwdriver-wrench" /> {plural(trace.length, 'tool call')}
        </span>
        <span>
          <Icon name="fas fa-comments" /> {plural(usage.llm_calls || 0, 'LLM call')}
        </span>
        <span>
          <Icon name="fas fa-coins" /> {formatNumber((usage.prompt_tokens || 0) + (usage.completion_tokens || 0))} tokens
        </span>
        <span>
          <Icon name="fas fa-microchip" /> {agent.model}
        </span>
      </div>
      <TraceList trace={trace} open={traceOpen} onToggle={onTraceToggle} />
    </div>
  )
}
