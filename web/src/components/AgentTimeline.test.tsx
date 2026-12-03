import { render, screen, within } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { AgentEvent } from '../api/types'
import { AgentTimeline, EMPTY_TIMELINE, TimelineSteps, applyAgentEvent, hasActivity, type Timeline } from './AgentTimeline'

const usage = (llm_calls: number, prompt_tokens: number, completion_tokens: number) => ({
  prompt_tokens,
  completion_tokens,
  llm_calls,
})

const searchArgs = { query: 'speculative decoding', from_year: 2022, to_year: null, sort: 'citations', limit: 10 }

/** Step 1 asked for two tools; the author search finished first, the paper search is still running */
const EVENTS: AgentEvent[] = [
  { event: 'run_started', data: { model: 'gpt-4o-mini', max_steps: 6 } },
  { event: 'step_started', data: { step: 1, final: false } },
  { event: 'llm_finished', data: { step: 1, tool_calls: 2, usage: usage(1, 1282, 104) } },
  { event: 'tool_started', data: { step: 1, call_id: 'call_a', tool: 'search_papers', arguments: searchArgs } },
  { event: 'tool_started', data: { step: 1, call_id: 'call_b', tool: 'search_authors', arguments: { name: 'Tri Dao' } } },
  {
    event: 'tool_finished',
    data: {
      step: 1,
      tool: 'search_authors',
      arguments: { name: 'Tri Dao' },
      result: '1 authors',
      duration_ms: 1432,
      call_id: 'call_b',
      preview: ['Tri Dao'],
    },
  },
]

const build = (events: AgentEvent[]): Timeline => events.reduce(applyAgentEvent, EMPTY_TIMELINE)

const stepRows = () => [...document.querySelectorAll('.agent-timeline > li')] as HTMLElement[]
const toolRows = (step: HTMLElement) => [...step.querySelectorAll('.timeline-tools > li')] as HTMLElement[]
const spinners = () => document.querySelectorAll('.fa-spin').length

describe('applyAgentEvent', () => {
  it('keeps the run, its steps, its tool calls and the running usage', () => {
    const timeline = build(EVENTS)
    expect(timeline.model).toBe('gpt-4o-mini')
    expect(timeline.maxSteps).toBe(6)
    expect([...timeline.steps]).toEqual([[1, { final: false, toolCalls: 2 }]])
    expect([...timeline.tools.keys()]).toEqual(['call_a', 'call_b'])
    expect(timeline.tools.get('call_a')).toEqual({ step: 1, tool: 'search_papers', arguments: searchArgs })
    expect(timeline.tools.get('call_b')).toMatchObject({ result: '1 authors', duration_ms: 1432, preview: ['Tri Dao'] })
    expect(timeline.usage).toEqual(usage(1, 1282, 104))
    expect(hasActivity(timeline)).toBe(true)
    expect(hasActivity(EMPTY_TIMELINE)).toBe(false)
  })

  it('announces only the milestones', () => {
    const announcements = EVENTS.reduce<(string | null)[]>((seen, _, i) => [...seen, build(EVENTS.slice(0, i + 1)).announcement], [])
    expect(announcements).toEqual([
      null,
      'Step 1 started',
      'Step 1: 2 tool calls',
      'Step 1: 2 tool calls',
      'Step 1: 2 tool calls',
      'Step 1: 2 tool calls',
    ])
    const answering = build([...EVENTS, { event: 'step_started', data: { step: 2, final: true } }])
    expect(answering.announcement).toBe('Step 2 started')
    const answered = applyAgentEvent(answering, { event: 'llm_finished', data: { step: 2, tool_calls: 0, usage: usage(2, 1, 1) } })
    expect(answered.announcement).toBe('Step 2 started')
    expect(answered.steps.get(2)).toEqual({ final: true, toolCalls: 0 })
  })

  it('merges events that arrive out of order', () => {
    // A step's llm_finished before its step_started keeps the tool count
    const counted = build([
      { event: 'llm_finished', data: { step: 1, tool_calls: 2, usage: usage(1, 10, 2) } },
      { event: 'step_started', data: { step: 1, final: false } },
    ])
    expect(counted.steps.get(1)).toEqual({ final: false, toolCalls: 2 })

    // A tool_finished before its tool_started keeps the result, duration and preview
    const finished = build([
      {
        event: 'tool_finished',
        data: {
          step: 1,
          tool: 'search_authors',
          arguments: { name: 'Tri Dao' },
          result: '1 authors',
          duration_ms: 1432,
          call_id: 'c',
          preview: ['Tri Dao'],
        },
      },
      { event: 'tool_started', data: { step: 1, call_id: 'c', tool: 'search_authors', arguments: { name: 'Tri Dao' } } },
    ])
    expect(finished.tools.get('c')).toEqual({
      step: 1,
      tool: 'search_authors',
      arguments: { name: 'Tri Dao' },
      result: '1 authors',
      duration_ms: 1432,
      preview: ['Tri Dao'],
    })
  })

  it('ignores events whose data it cannot use', () => {
    const timeline = build(EVENTS)
    const odd = [
      { event: 'step_started', data: null },
      { event: 'step_started', data: { step: 'two' } },
      { event: 'tool_started', data: { step: 1, tool: 'get_paper' } },
      { event: 'result', data: { status: 'success' } },
    ] as unknown as AgentEvent[]
    expect(odd.reduce(applyAgentEvent, timeline)).toBe(timeline)
  })
})

describe('AgentTimeline', () => {
  it('starts with a placeholder row and the typical duration', () => {
    render(<AgentTimeline timeline={EMPTY_TIMELINE} onCancel={() => {}} />)
    expect(screen.getByRole('heading', { name: 'The agent is researching your question' })).toBeInTheDocument()
    expect(document.querySelector('.loading-text p')).toHaveTextContent(/^0 s · usually 20-60 s$/)
    expect(stepRows().map((li) => li.textContent?.trim())).toEqual(['Starting the agent'])
    expect(document.querySelectorAll('.skeleton')).toHaveLength(3)
  })

  it('turns events into step and tool rows with readable labels, results and previews', () => {
    render(<AgentTimeline timeline={build(EVENTS)} onCancel={() => {}} />)
    expect(document.querySelector('.loading-text p')).toHaveTextContent(
      /^0 s · step 1 of up to 6 · 1 LLM call · 1,386 tokens · gpt-4o-mini$/,
    )
    const [step] = stepRows()
    expect(step).toHaveClass('done')
    expect(step.querySelector('.timeline-step')).toHaveTextContent('Step 1: 2 tool calls')
    expect(step.querySelector('.timeline-step i')).toHaveClass('fa-circle-check')

    const [search, authors] = toolRows(step)
    // Still running: a spinner, no result yet
    expect(search.querySelector('.tool-label')).toHaveTextContent('Search papers "speculative decoding" · since 2022 · most cited')
    expect(search.querySelector('i')).toHaveClass('fa-magnifying-glass')
    expect(search.querySelector('.tool-status i')).toHaveClass('fa-spin')
    expect(search.querySelector('.tool-status')).not.toHaveTextContent('→')
    expect(search.querySelector('code')).toHaveTextContent(
      'search_papers(query="speculative decoding", from_year=2022, sort="citations", limit=10)',
    )
    expect(search.querySelector('.tool-preview')).not.toBeInTheDocument()

    expect(authors).toHaveClass('done')
    expect(authors.querySelector('.tool-label')).toHaveTextContent('Find researchers "Tri Dao"')
    expect(authors.querySelector('.tool-status')).toHaveTextContent('→ 1 authors · 1,432 ms')
    expect(authors.querySelector('.tool-status i')).toHaveClass('fa-circle-check')
    expect(authors.querySelector('.tool-preview')).toHaveTextContent('Tri Dao')
  })

  it('labels the waiting steps by what the agent is doing', () => {
    const steps = (events: AgentEvent[]) => {
      const { unmount } = render(<TimelineSteps timeline={build(events)} />)
      const labels = stepRows().map((li) => li.querySelector('.timeline-step')?.textContent?.trim())
      unmount()
      return labels
    }
    expect(steps(EVENTS.slice(0, 2))).toEqual(['Step 1: deciding what to search'])
    expect(steps([...EVENTS, { event: 'step_started', data: { step: 2, final: false } }])).toEqual([
      'Step 1: 2 tool calls',
      'Step 2: reading the results',
    ])
    expect(steps([...EVENTS, { event: 'step_started', data: { step: 2, final: true } }]).at(-1)).toBe('Writing the answer')
    expect(
      steps([
        ...EVENTS,
        { event: 'step_started', data: { step: 2, final: false } },
        { event: 'llm_finished', data: { step: 2, tool_calls: 0, usage: usage(2, 9067, 443) } },
      ]).at(-1),
    ).toBe('Writing the answer')
  })

  it('marks a failed tool call', () => {
    const failing: AgentEvent[] = [
      ...EVENTS,
      {
        event: 'tool_finished',
        data: {
          step: 1,
          tool: 'search_papers',
          arguments: '{"query": ',
          result: 'error: arguments are not valid JSON',
          duration_ms: 0,
          call_id: 'call_a',
          preview: [],
        },
      },
    ]
    render(<TimelineSteps timeline={build(failing)} />)
    const [search] = toolRows(stepRows()[0])
    expect(search).toHaveClass('error')
    expect(search.querySelector('.tool-status i')).toHaveClass('fa-triangle-exclamation')
    expect(search.querySelector('.tool-status')).toHaveTextContent('→ error: arguments are not valid JSON · 0 ms')
    expect(search.querySelector('.tool-label')).toHaveTextContent(/^Search papers$/)
    expect(search.querySelector('code')).toHaveTextContent('search_papers({"query": )')
  })

  it('leaves out a preview that only repeats the result', () => {
    const title = 'Fast Inference from Transformers via Speculative Decoding'
    render(
      <TimelineSteps
        timeline={build([
          ...EVENTS.slice(0, 2),
          { event: 'tool_started', data: { step: 1, call_id: 'p', tool: 'get_paper', arguments: { paper_id: 'W1' } } },
          {
            event: 'tool_finished',
            data: {
              step: 1,
              tool: 'get_paper',
              arguments: { paper_id: 'W1' },
              result: title,
              duration_ms: 300,
              call_id: 'p',
              preview: [title],
            },
          },
        ])}
      />,
    )
    const [paper] = toolRows(stepRows()[0])
    expect(paper.querySelector('.tool-status')).toHaveTextContent(`→ ${title} · 300 ms`)
    expect(paper.querySelector('.tool-preview')).not.toBeInTheDocument()
  })

  it('shows what was still running as unfinished once the run has stopped', () => {
    render(<TimelineSteps timeline={build([...EVENTS, { event: 'step_started', data: { step: 2, final: false } }])} stopped />)
    expect(spinners()).toBe(0)
    const [first, second] = stepRows()
    expect(first).toHaveClass('done')
    expect(second).not.toHaveClass('active')
    expect(second.querySelector('.timeline-step i')).toHaveClass('far', 'fa-circle')
    expect(toolRows(first)[0].querySelector('.tool-status i')).toHaveClass('far', 'fa-circle')
    expect(within(first).getByText('Tri Dao')).toBeInTheDocument()
  })

  it('gives a tool call a row even when its step_started never came', () => {
    render(<TimelineSteps timeline={build(EVENTS.slice(3, 4))} />)
    expect(stepRows()).toHaveLength(1)
    expect(stepRows()[0].querySelector('.timeline-step')).toHaveTextContent('Step 1: deciding what to search')
    expect(toolRows(stepRows()[0])).toHaveLength(1)
  })
})
