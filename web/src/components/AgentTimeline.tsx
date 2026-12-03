/**
 * The agent's progress, live: one row per step, and under it one row per tool call, built from the
 * events POST /api/agent-search/stream sends. The page keeps the state (applyAgentEvent), so the
 * rows survive the card: after a failure they are shown in "What the agent did before it stopped".
 */
import type { AgentEvent, AgentUsage, TraceEntry } from '../api/types'
import { describeArgs, formatNumber, plural } from '../lib/format'
import { describeToolCall } from '../lib/toolLabels'
import { Icon } from './Icon'
import { LoadingFrame, useElapsedSeconds } from './LoadingCard'

export interface TimelineStep {
  /** The last step, where the model has to answer */
  final: boolean
  /** Set when the model has replied: how many tools it asked for (0 when it answered) */
  toolCalls?: number
}

export interface TimelineTool {
  step: number
  tool: string
  arguments: TraceEntry['arguments']
  /** Set by tool_finished */
  result?: string
  duration_ms?: number
  preview?: string[]
}

export interface Timeline {
  model: string | null
  maxSteps: number | null
  steps: ReadonlyMap<number, TimelineStep>
  /** By call id, in the order the calls started */
  tools: ReadonlyMap<string, TimelineTool>
  /** The running totals */
  usage: AgentUsage | null
  /** The last milestone, for screen readers */
  announcement: string | null
}

export const EMPTY_TIMELINE: Timeline = {
  model: null,
  maxSteps: null,
  steps: new Map(),
  tools: new Map(),
  usage: null,
  announcement: null,
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const num = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value : null)
const str = (value: unknown): string | null => (typeof value === 'string' ? value : null)
const args = (value: unknown): TraceEntry['arguments'] =>
  typeof value === 'string' || isRecord(value) ? (value as TraceEntry['arguments']) : {}

function usageOf(value: unknown): AgentUsage | null {
  if (!isRecord(value)) return null
  return {
    prompt_tokens: num(value.prompt_tokens) ?? 0,
    completion_tokens: num(value.completion_tokens) ?? 0,
    llm_calls: num(value.llm_calls) ?? 0,
  }
}

/** The timeline after one more event; events it can't use leave it unchanged */
export function applyAgentEvent(timeline: Timeline, agentEvent: AgentEvent): Timeline {
  // The server's JSON, checked here rather than trusted
  const { event } = agentEvent
  const data: unknown = agentEvent.data
  if (!isRecord(data)) return timeline
  switch (event) {
    case 'run_started':
      return { ...timeline, model: str(data.model), maxSteps: num(data.max_steps) }
    case 'step_started': {
      const step = num(data.step)
      if (step === null) return timeline
      // Merged, so an llm_finished that came first keeps its tool count
      const steps = new Map(timeline.steps).set(step, { ...timeline.steps.get(step), final: data.final === true })
      return { ...timeline, steps, announcement: `Step ${step} started` }
    }
    case 'llm_finished': {
      const step = num(data.step)
      if (step === null) return timeline
      const toolCalls = num(data.tool_calls) ?? 0
      const steps = new Map(timeline.steps).set(step, { final: timeline.steps.get(step)?.final ?? false, toolCalls })
      return {
        ...timeline,
        steps,
        usage: usageOf(data.usage) ?? timeline.usage,
        announcement: toolCalls > 0 ? `Step ${step}: ${plural(toolCalls, 'tool call')}` : timeline.announcement,
      }
    }
    case 'tool_started':
    case 'tool_finished': {
      const id = str(data.call_id)
      const step = num(data.step)
      if (id === null || step === null) return timeline
      const known = timeline.tools.get(id)
      const tool: TimelineTool = {
        ...known,
        step,
        tool: str(data.tool) ?? known?.tool ?? '',
        arguments: data.arguments === undefined && known ? known.arguments : args(data.arguments),
      }
      if (event === 'tool_finished') {
        tool.result = String(data.result ?? '')
        tool.duration_ms = num(data.duration_ms) ?? 0
        tool.preview = Array.isArray(data.preview) ? data.preview.filter((t): t is string => typeof t === 'string') : []
      }
      return { ...timeline, tools: new Map(timeline.tools).set(id, tool) }
    }
    default:
      return timeline
  }
}

/** Whether any step has started, so there is something to show */
export function hasActivity(timeline: Timeline): boolean {
  return timeline.steps.size > 0 || timeline.tools.size > 0
}

function stepLabel(step: number, { final, toolCalls }: TimelineStep): string {
  if (toolCalls) return `Step ${step}: ${plural(toolCalls, 'tool call')}`
  if (final || toolCalls === 0) return 'Writing the answer'
  return step === 1 ? `Step ${step}: deciding what to search` : `Step ${step}: reading the results`
}

interface TimelineStepsProps {
  timeline: Timeline
  /** The run is over without an answer: what was still running shows as unfinished, not spinning */
  stopped?: boolean
}

/** The steps and their tool calls */
export function TimelineSteps({ timeline, stopped = false }: TimelineStepsProps) {
  const steps = [...timeline.steps.entries()]
  const tools = [...timeline.tools.entries()]
  // A tool call in a step whose step_started never came still gets a row
  for (const [, tool] of tools) {
    if (!steps.some(([n]) => n === tool.step)) steps.push([tool.step, { final: false }])
  }
  steps.sort(([a], [b]) => a - b)
  const waiting = stopped ? 'far fa-circle' : 'fas fa-circle-notch fa-spin'

  return (
    <ol className="loading-steps agent-timeline">
      {steps.length === 0 && !stopped && (
        <li className="active">
          <div className="timeline-step">
            <Icon name={waiting} /> Starting the agent
          </div>
        </li>
      )}
      {steps.map(([n, step]) => {
        const done = (step.toolCalls ?? 0) > 0
        const stepTools = tools.filter(([, tool]) => tool.step === n)
        return (
          <li key={n} data-step={n} className={done ? 'done' : stopped ? undefined : 'active'}>
            <div className="timeline-step">
              <Icon name={done ? 'fas fa-circle-check' : waiting} /> {stepLabel(n, step)}
            </div>
            {stepTools.length > 0 && (
              <ul className="timeline-tools">
                {stepTools.map(([id, tool]) => (
                  <ToolRow key={id} tool={tool} stopped={stopped} />
                ))}
              </ul>
            )}
          </li>
        )
      })}
    </ol>
  )
}

function ToolRow({ tool, stopped }: { tool: TimelineTool; stopped: boolean }) {
  const { icon, label, detail } = describeToolCall(tool.tool, tool.arguments)
  const finished = tool.result !== undefined
  const failed = finished && String(tool.result).startsWith('error')
  let status = stopped ? 'far fa-circle' : 'fas fa-circle-notch fa-spin'
  if (finished) status = failed ? 'fas fa-triangle-exclamation' : 'fas fa-circle-check'
  // get_paper's result is already the title its preview would repeat
  const preview = tool.preview ?? []
  const showPreview = preview.length > 0 && !(preview.length === 1 && preview[0] === tool.result)
  return (
    <li className={failed ? 'error' : finished ? 'done' : undefined}>
      <Icon name={icon} />
      <div>
        <span className="tool-label">
          {label}
          {detail && <span className="tool-detail"> · {detail}</span>}
        </span>{' '}
        <span className="tool-status">
          <Icon name={status} />
          {finished && (
            <>
              {' '}
              → {tool.result} · {formatNumber(tool.duration_ms)} ms
            </>
          )}
        </span>
        {showPreview && <div className="tool-preview">{preview.join(' · ')}</div>}
        <code>
          {tool.tool}({describeArgs(tool.arguments)})
        </code>
      </div>
    </li>
  )
}

interface AgentTimelineProps {
  timeline: Timeline
  onCancel: () => void
}

/** The progress card in agent mode: what the run has used so far, then the steps as they happen */
export function AgentTimeline({ timeline, onCancel }: AgentTimelineProps) {
  const seconds = useElapsedSeconds()
  const { maxSteps, usage, model } = timeline
  const current = Math.max(0, ...timeline.steps.keys())
  const parts: string[] = []
  if (current > 0) parts.push(maxSteps ? `step ${current} of up to ${maxSteps}` : `step ${current}`)
  if (model !== null || usage !== null) {
    parts.push(plural(usage?.llm_calls ?? 0, 'LLM call'))
    parts.push(`${formatNumber((usage?.prompt_tokens ?? 0) + (usage?.completion_tokens ?? 0))} tokens`)
  }
  if (model) parts.push(model)
  if (parts.length === 0) parts.push('usually 20-60 s')

  return (
    <LoadingFrame
      title="The agent is researching your question"
      meta={
        <>
          <span id="elapsed">{seconds}</span> s · {parts.join(' · ')}
        </>
      }
      className="agent-progress"
      below={<TimelineSteps timeline={timeline} />}
      onCancel={onCancel}
    />
  )
}
