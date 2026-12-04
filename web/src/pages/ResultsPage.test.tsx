import { act, screen, waitFor, within } from '@testing-library/react'
import { useLayoutEffect } from 'react'
import { Route, Routes, useNavigate, useNavigationType } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CONNECTION_LOST } from '../api/stream'
import type { AgentResult, Paper, SearchResult } from '../api/types'
import { STORAGE_KEYS, resultCacheKey } from '../lib/storage'
import { setCsrfToken } from '../api/client'
import { agentResult, meDisabled, meGithub, meGoogle, meSignedOut, searchResult } from '../test/fixtures'
import { frame, json, liveSse, mockApi, sse } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { useAuth } from '../state/auth'
import { ResultsRoute } from './ResultsPage'

const QUERY = 'Speculative decoding to speed up large language model inference'
const searchUrl = `/results?${new URLSearchParams({ q: QUERY })}`
const agentUrl = `/results?${new URLSearchParams({ q: QUERY, mode: 'agent' })}`
const STREAM = 'POST /api/agent-search/stream'

/**
 * The events of a whole agent run that ends in `result`, as the stream sends them: each step of
 * the trace (its tool calls started, then finished), then the step that writes the answer
 */
function runFrames(result: AgentResult = agentResult): string[] {
  const { trace, usage, model } = result.agent
  const steps = [...new Set(trace.map((entry) => entry.step))]
  const calls = trace.map((entry, i) => ({ entry, id: `call_${i + 1}` }))
  const frames = [': stream opened\n\n', frame('run_started', { model, max_steps: 6 })]
  for (const step of steps) {
    const mine = calls.filter(({ entry }) => entry.step === step)
    frames.push(
      frame('step_started', { step, final: false }),
      frame('llm_finished', { step, tool_calls: mine.length, usage: { ...usage, llm_calls: step } }),
      ...mine.map(({ entry, id }) =>
        frame('tool_started', { step, call_id: id, tool: entry.tool, arguments: entry.arguments }),
      ),
      ...mine.map(({ entry, id }) => frame('tool_finished', { ...entry, call_id: id, preview: [] })),
    )
  }
  const last = steps.length + 1
  frames.push(
    frame('step_started', { step: last, final: false }),
    ': ping\n\n',
    frame('llm_finished', { step: last, tool_calls: 0, usage }),
    frame('result', { ...result, run_id: null }),
  )
  return frames
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const cards = () => screen.queryAllByRole('article')
const titles = () => cards().map((card) => within(card).getByRole('heading', { level: 3 }).textContent)
const count = () => document.getElementById('results-count')
const steps = () => [...document.querySelectorAll('.loading-steps li')].map((li) => li.className)
const timelineSteps = () =>
  [...document.querySelectorAll('.agent-timeline > li')].map((li) => li.querySelector('.timeline-step')?.textContent?.trim())
const toolRows = () => [...document.querySelectorAll('.timeline-tools > li')] as HTMLElement[]
const meta = () => document.querySelector('.loading-text p')
const status = () => document.getElementById('status') as HTMLElement

function paper(id: string, fields: Partial<Paper> = {}): Paper {
  return {
    id,
    title: `Paper ${id}`,
    authors: ['A. Author'],
    publication_date: null,
    journal: null,
    abstract: null,
    doi: null,
    url: null,
    citations: 0,
    open_access: false,
    type: 'journal-article',
    ...fields,
  }
}

function withPapers(results: Paper[], processingTime = 1.25): SearchResult {
  return {
    ...structuredClone(searchResult),
    results,
    metadata: { ...searchResult.metadata, returned_results: results.length, processing_time: processingTime },
  }
}

/** The results page and a stand-in detail page with a Back button, to go there and come Back */
function ResultsAndPaper() {
  return (
    <Routes>
      <Route path="/results" element={<ResultsRoute />} />
      <Route path="/paper" element={<GoBack />} />
    </Routes>
  )
}

function GoBack() {
  const navigate = useNavigate()
  return (
    <button type="button" onClick={() => navigate(-1)}>
      Back to results
    </button>
  )
}

/** Reports how the router reached each rendered location (PUSH, POP or REPLACE) */
function NavigationTypeProbe({ onRender }: { onRender: (type: string) => void }) {
  onRender(useNavigationType())
  return null
}

/** Reports, in each commit's layout phase (where ScrollManager restores the offset), how many cards are in the DOM */
function CommitProbe({ onCommit }: { onCommit: (cards: number) => void }) {
  useLayoutEffect(() => {
    onCommit(document.querySelectorAll('article').length)
  })
  return null
}

/** The compact search box's Search button */
const searchButton = () => document.querySelector('#search-form button[type="submit"]') as HTMLButtonElement

afterEach(() => {
  vi.useRealTimers()
})

describe('ResultsPage: running the search', () => {
  it('shows the pipeline progress, then the results, and remembers the search', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const response = deferred<Response>()
    const { calls } = mockApi({ 'POST /api/search': () => response.promise })
    renderPage(<ResultsRoute />, { route: `/results?${new URLSearchParams({ q: QUERY, from: '2020', oa: '1' })}` })

    expect(document.title).toBe(`${QUERY.slice(0, 60)} · LitFinder`)
    expect(screen.getByRole('heading', { name: 'Finding papers' })).toBeInTheDocument()
    expect(screen.getByText(/usually about 5 s/)).toBeInTheDocument()
    expect(steps()).toEqual(['active', '', ''])
    expect(document.querySelectorAll('.skeleton')).toHaveLength(3)
    // The elapsed counter is outside the live region
    expect(status()).not.toContainElement(document.getElementById('elapsed'))

    act(() => vi.advanceTimersByTime(2000))
    expect(steps()).toEqual(['done', 'active', ''])
    expect(Number(document.getElementById('elapsed')?.textContent)).toBeGreaterThanOrEqual(2)
    act(() => vi.advanceTimersByTime(2000))
    expect(steps()).toEqual(['done', 'done', 'active'])

    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body).toEqual({
      query: QUERY,
      options: { max_results: 20, from_year: 2020, open_access_only: true },
    })

    response.resolve(json(searchResult))
    await waitFor(() => expect(count()).toHaveTextContent('3 papers · found in 4.8 s'))
    expect(document.querySelector('.loading-card')).not.toBeInTheDocument()
    expect(titles()).toEqual([
      'Fast Inference from Transformers via Speculative Decoding',
      'Medusa: Simple LLM Inference Acceleration Framework with Multiple Decoding Heads',
      'Attention Is All You Need',
    ])
    expect(screen.getByLabelText('Rank 1')).toBeInTheDocument()
    // Focus moves to the results
    await waitFor(() => expect(count()).toHaveFocus())

    const key = resultCacheKey(`?${new URLSearchParams({ q: QUERY, from: '2020', oa: '1' })}`)
    const cached = JSON.parse(sessionStorage.getItem(key) ?? 'null')
    expect(cached).toEqual(searchResult)
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.recent) ?? '[]')).toEqual([{ query: QUERY, mode: 'search' }])
    const seen = JSON.parse(sessionStorage.getItem(STORAGE_KEYS.seen) ?? '{}')
    expect(seen.W2963403868).toMatchObject({ title: 'Attention Is All You Need', rank: 3 })
  })

  it('moves focus to the results, and says how many it found, when focus was on the page itself', async () => {
    const response = deferred<Response>()
    mockApi({ 'POST /api/search': () => response.promise })
    renderPage(
      <main id="main" tabIndex={-1}>
        <ResultsRoute />
      </main>,
      { route: searchUrl },
    )
    // A click on the page's text, or "Skip to content", puts focus on <main>
    act(() => document.getElementById('main')?.focus())
    response.resolve(json(searchResult))
    await waitFor(() => expect(count()).toHaveFocus())
    expect(status()).toHaveTextContent('Found 3 papers')
  })

  it('leaves focus where the reader put it, and still says how many it found', async () => {
    const response = deferred<Response>()
    mockApi({ 'POST /api/search': () => response.promise })
    renderPage(<ResultsRoute />, { route: searchUrl })
    const box = screen.getByRole('textbox', { name: "Describe the research you're looking for" })
    act(() => box.focus())
    response.resolve(json(searchResult))
    await waitFor(() => expect(status()).toHaveTextContent('Found 3 papers'))
    expect(box).toHaveFocus()
  })

  it('sends one request under StrictMode', async () => {
    const { calls } = mockApi({ 'POST /api/search': () => json(searchResult) })
    renderPage(<ResultsRoute />, { route: searchUrl })
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toHaveLength(1)
  })

  it('renders a cached answer in the first commit, without a request', async () => {
    sessionStorage.setItem(resultCacheKey(`?${new URLSearchParams({ q: QUERY })}`), JSON.stringify(searchResult))
    const { calls } = mockApi({})
    const commits: number[] = []
    renderPage(
      <>
        <ResultsRoute />
        <CommitProbe onCommit={(cards) => commits.push(cards)} />
      </>,
      { route: searchUrl },
    )
    // The list is in the DOM by the first commit's layout effects, where ScrollManager restores the offset
    expect(commits[0]).toBe(3)
    expect(count()).toHaveTextContent('3 papers · found in 4.8 s')
    expect(cards()).toHaveLength(3)
    expect(count()).not.toHaveFocus()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toHaveLength(0)
    // Only searches that ran are added to the recent searches
    expect(localStorage.getItem(STORAGE_KEYS.recent)).toBeNull()
  })

  it.each([
    ['no list of papers', { results: 'nope' }],
    ['a paper field that is not text', withPapers([paper('W1', { journal: {} as unknown as string })])],
  ])('ignores a cache entry with %s and searches again', async (_, entry) => {
    sessionStorage.setItem(resultCacheKey(`?${new URLSearchParams({ q: QUERY })}`), JSON.stringify(entry))
    const { calls } = mockApi({ 'POST /api/search': () => json(searchResult) })
    renderPage(<ResultsRoute />, { route: searchUrl })
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    expect(calls).toHaveLength(1)
  })

  it('asks for a search when the URL has none', () => {
    const { calls } = mockApi({})
    renderPage(<ResultsRoute />, { route: '/results' })
    expect(document.title).toBe('Results · LitFinder')
    expect(within(status()).getByRole('heading', { name: 'Start with a search' })).toBeInTheDocument()
    expect(calls).toHaveLength(0)
  })

  it('prefills the compact search box from the URL', () => {
    mockApi({ 'POST /api/search': () => new Promise<Response>(() => {}) })
    renderPage(<ResultsRoute />, { route: `/results?${new URLSearchParams({ q: QUERY, minc: '10' })}` })
    const box = screen.getByRole('textbox', { name: "Describe the research you're looking for" })
    expect(box).toHaveValue(QUERY)
    expect(box).toHaveAttribute('rows', '1')
    expect(document.getElementById('filters-active')).toHaveTextContent('· 1')
  })

  it('cancels the search, and Run again searches again', async () => {
    const { calls } = mockApi({
      'POST /api/search': () => (calls.length > 1 ? json(searchResult) : new Promise<Response>(() => {})),
    })
    const { user } = renderPage(<ResultsRoute />, { route: searchUrl })
    await waitFor(() => expect(calls).toHaveLength(1))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await within(status()).findByRole('heading', { name: 'Search cancelled' })).toBeInTheDocument()
    expect(status()).toHaveTextContent('Edit your request above, or run it again.')
    // Cancel went with the progress card: keyboard focus is on Run again, not the top of the page
    expect(screen.getByRole('button', { name: 'Run again' })).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Run again' }))
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    expect(calls).toHaveLength(2)
  })

  it('searches again when the same search is submitted after Cancel, replacing the entry', async () => {
    const { calls } = mockApi({
      'POST /api/search': () => (calls.length > 1 ? json(searchResult) : new Promise<Response>(() => {})),
    })
    const types: string[] = []
    const { user, location } = renderPage(
      <>
        <ResultsRoute />
        <NavigationTypeProbe onRender={(type) => types.push(type)} />
      </>,
      { route: searchUrl },
    )
    await waitFor(() => expect(calls).toHaveLength(1))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await within(status()).findByRole('heading', { name: 'Search cancelled' })).toBeInTheDocument()
    const before = location().key

    // Unchanged, as a reload of the old page: a fresh page, and no second copy of the entry
    await user.click(searchButton())
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    expect(calls).toHaveLength(2)
    expect(`${location().pathname}${location().search}`).toBe(searchUrl)
    expect(location().key).not.toBe(before)
    expect(types.at(-1)).toBe('REPLACE')
  })

  it('shows the cached answer again when the same search is submitted, without a request', async () => {
    const { calls } = mockApi({ 'POST /api/search': () => json(searchResult) })
    const { user } = renderPage(<ResultsRoute />, { route: searchUrl })
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    await user.click(searchButton())
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toHaveLength(1)
  })

  it('leaves focus where the reader is typing when the answer arrives', async () => {
    const response = deferred<Response>()
    mockApi({ [STREAM]: () => response.promise })
    const { user } = renderPage(<ResultsRoute />, { route: agentUrl })
    const box = screen.getByRole('textbox', { name: "Describe the research you're looking for" })
    await user.click(box)
    await user.type(box, ' for drug discovery')

    response.resolve(sse(runFrames()))
    await waitFor(() => expect(count()).toHaveTextContent('2 papers'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(box).toHaveFocus()
    expect(box).toHaveValue(`${QUERY} for drug discovery`)
  })
})

describe('ResultsPage: errors', () => {
  it('searches again when the same search is submitted after an error', async () => {
    let fail = true
    const { calls } = mockApi({
      'POST /api/search': () =>
        fail ? json({ status: 'error', message: 'The LLM provider returned an error' }, 502) : json(searchResult),
    })
    const { user } = renderPage(<ResultsRoute />, { route: searchUrl })
    expect(await within(status()).findByRole('heading', { name: "The search didn't work" })).toBeInTheDocument()
    fail = false
    await user.click(searchButton())
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    expect(calls).toHaveLength(2)
  })

  it('shows the server message and Try again', async () => {
    let fail = true
    mockApi({
      'POST /api/search': () =>
        fail ? json({ status: 'error', message: 'The LLM provider returned an error' }, 502) : json(searchResult),
    })
    const { user } = renderPage(<ResultsRoute />, { route: searchUrl })
    const state = await within(status()).findByRole('heading', { name: "The search didn't work" })
    expect(state.closest('.state')).toHaveClass('state', 'error')
    expect(status()).toHaveTextContent('The LLM provider returned an error')
    expect(screen.queryByRole('button', { name: 'Use fast search instead' })).not.toBeInTheDocument()

    fail = false
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
  })

  it('calls a budget or rate-limit message from OpenAlex "busy"', async () => {
    mockApi({ 'POST /api/search': () => json({ status: 'error', message: 'OpenAlex daily budget exhausted' }, 502) })
    renderPage(<ResultsRoute />, { route: searchUrl })
    expect(await within(status()).findByRole('heading', { name: 'The paper database is busy' })).toBeInTheDocument()
    expect(status()).toHaveTextContent('OpenAlex daily budget exhausted. Try again later.')
  })

  it('offers the fast search when an agent search fails, and keeps what the agent did', async () => {
    const failed = {
      status: 'error',
      message: 'Agent search failed: timeout',
      original_query: QUERY,
      results: [],
      agent: agentResult.agent,
      metadata: { total_results: 0, processing_time: 61.2 },
      response_time: 61.3,
      run_id: null,
    }
    const frames = runFrames().slice(0, -3) // Step 3 started, then the LLM call failed
    mockApi({ [STREAM]: () => sse([...frames, frame('result', failed)]) })
    const { user, location } = renderPage(<ResultsRoute />, { route: agentUrl })
    expect(await within(status()).findByRole('heading', { name: "The search didn't work" })).toBeInTheDocument()
    expect(status()).toHaveTextContent('Agent search failed: timeout')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
    expect(document.querySelector('.loading-card')).not.toBeInTheDocument()

    // The partial timeline, closed, below the error and outside the live region
    const partial = document.querySelector('details.timeline-partial') as HTMLDetailsElement
    expect(partial.open).toBe(false)
    expect(status()).not.toContainElement(partial)
    expect(partial.querySelector('summary')).toHaveTextContent('What the agent did before it stopped')
    expect(timelineSteps()).toEqual(['Step 1: 2 tool calls', 'Step 2: 2 tool calls', 'Step 3: reading the results'])
    expect(toolRows()).toHaveLength(4)
    expect(toolRows()[3]).toHaveClass('error')
    expect(partial.querySelectorAll('.fa-spin')).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Use fast search instead' }))
    expect(`${location().pathname}${location().search}`).toBe(searchUrl)
  })

  it('says when the connection was lost before the answer, and keeps the partial timeline', async () => {
    mockApi({ [STREAM]: () => sse(runFrames().slice(0, 6)) })
    renderPage(<ResultsRoute />, { route: agentUrl })
    expect(await within(status()).findByRole('heading', { name: "The search didn't work" })).toBeInTheDocument()
    expect(status()).toHaveTextContent(CONNECTION_LOST)
    expect(screen.getByRole('button', { name: 'Use fast search instead' })).toBeInTheDocument()
    expect(timelineSteps()).toEqual(['Step 1: 2 tool calls'])
    expect(toolRows()).toHaveLength(2)
  })

  it('says when the agent stopped unexpectedly', async () => {
    const message = 'The agent stopped unexpectedly. Please try again.'
    mockApi({ [STREAM]: () => sse([...runFrames().slice(0, 3), frame('error', { status: 'error', message })]) })
    renderPage(<ResultsRoute />, { route: agentUrl })
    expect(await within(status()).findByRole('heading', { name: "The search didn't work" })).toBeInTheDocument()
    expect(status()).toHaveTextContent(message)
    expect(timelineSteps()).toEqual(['Step 1: deciding what to search'])
  })

  it('shows no partial timeline when the agent never started', async () => {
    mockApi({ [STREAM]: () => json({ status: 'error', message: 'Agent search failed: no agent' }, 500) })
    renderPage(<ResultsRoute />, { route: agentUrl })
    expect(await within(status()).findByRole('heading', { name: "The search didn't work" })).toBeInTheDocument()
    expect(document.querySelector('details.timeline-partial')).not.toBeInTheDocument()
  })

  it('counts down a usage limit (429) before Try again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const message = "You've reached the demo limit of 10 searches per hour. Please try again in 1 minutes."
    let limited = true
    const { calls } = mockApi({
      'POST /api/search': () =>
        limited
          ? json({ status: 'error', message, code: 'rate_limited', retry_after: 65 }, 429, { 'Retry-After': '65' })
          : json(searchResult),
    })
    const { user } = renderPage(<ResultsRoute />, { route: searchUrl })

    const alert = await screen.findByRole('alert')
    expect(within(alert).getByRole('heading', { name: 'Demo limit reached' })).toBeInTheDocument()
    expect(alert).toHaveTextContent(message)
    expect(screen.getByText('Try again in 1:05')).toBeInTheDocument()
    // The countdown is not read out every second
    expect(alert).not.toHaveTextContent('Try again in')
    const retry = screen.getByRole('button', { name: 'Try again' })
    expect(retry).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Use fast search instead' })).not.toBeInTheDocument()

    // Let React start the countdown (its effect runs on a real macrotask), then jump ahead.
    // Real time passes too (shouldAdvanceTime), so allow a second either way.
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    act(() => vi.advanceTimersByTime(60_000))
    expect(screen.getByText(/^Try again in 0:0[4-6]$/)).toBeInTheDocument()
    expect(retry).toBeDisabled()
    act(() => vi.advanceTimersByTime(7_000))
    expect(screen.queryByText(/Try again in/)).not.toBeInTheDocument()
    expect(retry).toBeEnabled()

    limited = false
    await user.click(retry)
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    expect(calls).toHaveLength(2)
  })

  it('says when the agent is busy and offers the fast search', async () => {
    mockApi({
      [STREAM]: () =>
        json(
          { status: 'error', message: 'Too many agent searches are running. Try again shortly.', code: 'busy', retry_after: 30 },
          503,
          { 'Retry-After': '30' },
        ),
    })
    const { user, location } = renderPage(<ResultsRoute />, { route: agentUrl })
    expect(await screen.findByRole('heading', { name: 'The agent is busy' })).toBeInTheDocument()
    expect(screen.getByText('Try again in 0:30')).toBeInTheDocument()
    expect(document.querySelector('details.timeline-partial')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Use fast search instead' }))
    expect(`${location().pathname}${location().search}`).toBe(searchUrl)
  })

  it('counts down a usage limit (429) on an agent search, then streams it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const message = "You've reached the demo limit of 5 agent searches per hour. Please try again in 1 minutes."
    let limited = true
    const { calls } = mockApi({
      [STREAM]: () =>
        limited
          ? json({ status: 'error', message, code: 'rate_limited', retry_after: 3 }, 429, { 'Retry-After': '3' })
          : sse(runFrames()),
    })
    const { user } = renderPage(<ResultsRoute />, { route: agentUrl })
    const alert = await screen.findByRole('alert')
    expect(within(alert).getByRole('heading', { name: 'Demo limit reached' })).toBeInTheDocument()
    expect(screen.getByText('Try again in 0:03')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Use fast search instead' })).toBeInTheDocument()
    const retry = screen.getByRole('button', { name: 'Try again' })
    expect(retry).toBeDisabled()

    await act(() => new Promise((resolve) => setTimeout(resolve, 50)))
    act(() => vi.advanceTimersByTime(4_000))
    expect(retry).toBeEnabled()
    limited = false
    await user.click(retry)
    await waitFor(() => expect(count()).toHaveTextContent('2 papers'))
    expect(calls).toHaveLength(2)
  })
})

describe('ResultsPage: pipeline results', () => {
  it('shows what the pipeline searched for', async () => {
    const result = structuredClone(searchResult)
    result.metadata.recall = {
      strategy: 'hybrid',
      queries: ['speculative decoding', 'draft model verification'],
      semantic_query: 'x',
      citation_expansion: true,
    }
    mockApi({ 'POST /api/search': () => json(result) })
    renderPage(<ResultsRoute />, { route: searchUrl })
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    const plan = document.getElementById('query-plan') as HTMLElement
    expect(plan).toHaveTextContent(/^Searched OpenAlex with/)
    expect([...plan.querySelectorAll('.chip')].map((chip) => chip.textContent)).toEqual([
      ' Semantic search on your request',
      'speculative decoding',
      'draft model verification',
      ' + papers the best matches cite most',
    ])
  })

  it('renders no query plan when recall reports nothing', async () => {
    const result = structuredClone(searchResult)
    result.metadata.recall = null
    mockApi({ 'POST /api/search': () => json(result) })
    renderPage(<ResultsRoute />, { route: searchUrl })
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    expect(document.getElementById('query-plan')).not.toBeInTheDocument()
  })

  it('says "1 paper" and leaves out the time when the server sent none', async () => {
    mockApi({ 'POST /api/search': () => json(withPapers([paper('W1')], 0)) })
    renderPage(<ResultsRoute />, { route: searchUrl })
    await waitFor(() => expect(count()?.textContent).toBe('1 paper'))
  })

  it('sorts and narrows in the browser; Clear keeps the sort', async () => {
    const papers = [
      paper('W1', { title: 'Undated', citations: 50, type: 'preprint' }),
      paper('W2', { title: 'Old', publication_date: '2001-01-01', citations: 900, open_access: true }),
      paper('W3', { title: 'New', publication_date: '2024-05-01', citations: 5, type: 'review' }),
      paper('W4', { title: 'Mid', publication_date: '2015-03-01', citations: 120, type: 'dataset' }),
    ]
    mockApi({ 'POST /api/search': () => json(withPapers(papers)) })
    const { user } = renderPage(<ResultsRoute />, { route: searchUrl })
    await waitFor(() => expect(count()).toHaveTextContent('4 papers · found in 1.3 s'))
    expect(titles()).toEqual(['Undated', 'Old', 'New', 'Mid'])

    const sort = screen.getByRole('combobox', { name: 'Sort by' })
    await user.selectOptions(sort, 'Most cited')
    expect(titles()).toEqual(['Old', 'Mid', 'Undated', 'New'])
    await user.selectOptions(sort, 'Newest')
    expect(titles()).toEqual(['New', 'Mid', 'Old', 'Undated'])
    await user.selectOptions(sort, 'Oldest')
    expect(titles()).toEqual(['Undated', 'Old', 'Mid', 'New'])
    // The ranks stay the server's
    expect(within(cards()[0]).getByLabelText('Rank 1')).toBeInTheDocument()

    const toggle = screen.getByRole('button', { name: /Narrow down/ })
    const panel = document.getElementById('refine-panel') as HTMLElement
    expect(panel).not.toBeVisible()
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(panel).toBeVisible()

    // Only the known types among the results are offered
    const type = screen.getByRole('combobox', { name: 'Type' })
    expect(within(type).getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Any type',
      'Preprint',
      'Journal article',
      'Review',
    ])

    // A paper without a year is left out once "Published from" is set
    await user.type(screen.getByRole('spinbutton', { name: 'Published from' }), '2010')
    expect(titles()).toEqual(['Mid', 'New'])
    expect(count()).toHaveTextContent('2 of 4 papers')
    expect(toggle).toHaveTextContent('Narrow down · 1')

    await user.type(screen.getByRole('spinbutton', { name: 'Min. citations' }), '100')
    expect(titles()).toEqual(['Mid'])
    expect(count()).toHaveTextContent(/^1 of 4 papers/)
    expect(toggle).toHaveTextContent('Narrow down · 2')

    await user.click(screen.getByRole('checkbox', { name: 'Open access only' }))
    expect(cards()).toHaveLength(0)
    expect(screen.getByRole('heading', { name: 'Nothing matches these filters' })).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(toggle).toHaveTextContent(/^\s*Narrow down$/)
    expect(sort).toHaveValue('oldest')
    expect(titles()).toEqual(['Undated', 'Old', 'Mid', 'New'])

    await user.selectOptions(type, 'Review')
    expect(titles()).toEqual(['New'])
  })

  it('links each paper to its detail page with router state, so it can offer "Back to results"', async () => {
    mockApi({ 'POST /api/search': () => json(searchResult) })
    const { user, location } = renderPage(<ResultsRoute />, { route: searchUrl })
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    await user.click(within(cards()[2]).getByRole('link', { name: 'Details' }))
    expect(`${location().pathname}${location().search}`).toBe('/paper?id=W2963403868')
    expect(location().state).toEqual({ from: 'results' })
  })

  it('suggests loosening the filters, or agent mode, when nothing was found', async () => {
    mockApi({ 'POST /api/search': () => json(withPapers([])) })
    const url = `/results?${new URLSearchParams({ q: QUERY, minc: '500', type: 'review' })}`
    const { user, location } = renderPage(<ResultsRoute />, { route: url })
    expect(await within(status()).findByRole('heading', { name: 'No papers found' })).toBeInTheDocument()
    expect(status()).toHaveTextContent('Your filters may be too strict. Try removing some of them.')
    expect(document.getElementById('results')).not.toBeInTheDocument()

    // Agent mode drops the filters
    await user.click(screen.getByRole('button', { name: 'Try agent mode' }))
    expect(`${location().pathname}${location().search}`).toBe(agentUrl)
  })

  it('suggests other words when nothing was found without filters', async () => {
    mockApi({ 'POST /api/search': () => json(withPapers([])) })
    renderPage(<ResultsRoute />, { route: searchUrl })
    expect(await within(status()).findByRole('heading', { name: 'No papers found' })).toBeInTheDocument()
    expect(status()).toHaveTextContent('Try describing your topic with different or more general terms.')
  })
})

describe('ResultsPage: agent answers', () => {
  it('shows the summary, stats, trace, researchers and why each paper is there', async () => {
    const { calls } = mockApi({ [STREAM]: () => sse(runFrames()) })
    renderPage(<ResultsRoute />, { route: agentUrl })
    expect(screen.getByRole('heading', { name: 'The agent is researching your question' })).toBeInTheDocument()
    expect(screen.getByText(/usually 20-60 s/)).toBeInTheDocument()
    expect(timelineSteps()).toEqual(['Starting the agent'])

    await waitFor(() => expect(count()).toHaveTextContent('2 papers · found in 27.4 s'))
    expect(calls[0].body).toEqual({ query: QUERY, options: {} })
    expect(document.getElementById('query-plan')).not.toBeInTheDocument()

    const card = document.querySelector('.agent-card') as HTMLElement
    expect(within(card).getByRole('heading', { name: 'What the agent found' })).toBeInTheDocument()
    expect(card).toHaveTextContent(agentResult.summary)
    expect([...card.querySelectorAll('.agent-stats span')].map((s) => s.textContent?.trim())).toEqual([
      '4 tool calls',
      '3 LLM calls',
      '19,524 tokens',
      'gpt-4o',
    ])
    const rows = [...card.querySelectorAll('.trace li')]
    expect(rows).toHaveLength(4)
    expect(rows[0]).toHaveTextContent(
      'Step 1search_papers(query="speculative decoding LLM inference", from_year=2022, sort="citations", limit=10)→ 8 papers · 1,432 ms',
    )
    expect(rows[3]).toHaveClass('error')
    expect(rows[3]).toHaveTextContent('get_author_papers({"author_id": "A50112)→ error: arguments are not valid JSON · 0 ms')

    const side = document.getElementById('side') as HTMLElement
    expect(document.getElementById('results-layout')).toHaveClass('results-layout', 'with-side')
    expect(within(side).getByRole('heading', { name: 'Researchers to know' })).toBeInTheDocument()
    const people = [...side.querySelectorAll('.person')]
    expect(within(people[0] as HTMLElement).getByRole('link', { name: 'Yaniv Leviathan' })).toHaveAttribute(
      'href',
      'https://openalex.org/A5023888391',
    )
    expect(people[0].querySelector('.person-meta')).toHaveTextContent('Google · h-index 12 · 2,210 citations')
    expect(people[1].querySelector('.person-meta')?.textContent).toBe('5,120 citations')
    expect(people[1]).toHaveTextContent('Works on fast inference, including multi-head decoding.')

    expect(cards()[0]).toHaveTextContent("Why it's here: Introduces speculative decoding and proves the outputs are unchanged.")
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.recent) ?? '[]')).toEqual([{ query: QUERY, mode: 'agent' }])
  })

  it('says "1 tool call" and "1 LLM call"', async () => {
    const result: AgentResult = structuredClone(agentResult)
    result.agent.trace = result.agent.trace.slice(0, 1)
    result.agent.usage.llm_calls = 1
    mockApi({ [STREAM]: () => sse(runFrames(result)) })
    renderPage(<ResultsRoute />, { route: agentUrl })
    await waitFor(() => expect(document.querySelector('.agent-stats')).toHaveTextContent('1 tool call'))
    expect(document.querySelector('.agent-stats')).not.toHaveTextContent('1 tool calls')
    expect(document.querySelector('.agent-stats')).toHaveTextContent('1 LLM call')
    expect(document.querySelector('.agent-stats')).not.toHaveTextContent('1 LLM calls')
  })

  it('keeps the summary and researchers above "No papers found" when the agent found no papers', async () => {
    const result: AgentResult = { ...structuredClone(agentResult), results: [] }
    mockApi({ [STREAM]: () => sse(runFrames(result)) })
    renderPage(<ResultsRoute />, { route: agentUrl })
    const heading = await screen.findByRole('heading', { name: 'What the agent found' })
    await waitFor(() => expect(heading).toHaveFocus())
    expect(document.querySelector('.agent-card')).toHaveTextContent(agentResult.summary)
    const people = screen.getByRole('heading', { name: 'Researchers to know' })
    const empty = within(document.getElementById('results') as HTMLElement).getByRole('heading', { name: 'No papers found' })
    // In document order, so also when the narrow layout puts the researchers under the summary
    expect(heading.compareDocumentPosition(people) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(people.compareDocumentPosition(empty) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(empty.closest('.state')).toHaveTextContent('Try describing your topic with different or more general terms.')
    expect(screen.queryByRole('button', { name: 'Try agent mode' })).not.toBeInTheDocument()
    expect(count()).not.toBeInTheDocument()
  })
})

describe("ResultsPage: the agent's steps, live", () => {
  const agentKey = resultCacheKey(`?${new URLSearchParams({ q: QUERY, mode: 'agent' })}`)

  it('shows each step and tool call as its events arrive, then the answer', async () => {
    const stream = liveSse()
    const { calls } = mockApi({ [STREAM]: () => stream.response })
    renderPage(<ResultsRoute />, { route: agentUrl })
    await waitFor(() => expect(calls).toHaveLength(1))
    expect(calls[0].body).toEqual({ query: QUERY, options: {} })
    expect(calls[0].headers.get('Accept')).toBe('text/event-stream')
    const frames = runFrames()

    // ": stream opened", run_started, step 1 started
    stream.send(...frames.slice(0, 3))
    await waitFor(() => expect(timelineSteps()).toEqual(['Step 1: deciding what to search']))
    expect(meta()).toHaveTextContent(/^\d+ s · step 1 of up to 6 · 0 LLM calls · 0 tokens · gpt-4o$/)
    expect(status()).toHaveTextContent('Step 1 started')
    // The rows and the elapsed counter are outside the live region
    expect(status()).not.toContainElement(document.querySelector('.agent-timeline') as HTMLElement)
    expect(status()).not.toContainElement(document.getElementById('elapsed'))

    // The model asked for two tools, and both started
    stream.send(...frames.slice(3, 6))
    await waitFor(() => expect(toolRows()).toHaveLength(2))
    expect(timelineSteps()).toEqual(['Step 1: 2 tool calls'])
    expect(status()).toHaveTextContent('Step 1: 2 tool calls')
    expect(meta()).toHaveTextContent('step 1 of up to 6 · 1 LLM call · 19,524 tokens · gpt-4o')
    expect(toolRows().map((row) => row.querySelector('.tool-label')?.textContent)).toEqual([
      'Search papers "speculative decoding LLM inference" · since 2022 · most cited',
      'Find researchers "Yaniv Leviathan"',
    ])
    expect(toolRows().map((row) => row.querySelector('.tool-status .fa-spin') !== null)).toEqual([true, true])

    // The second call finishes first
    stream.send(frame('tool_finished', { ...agentResult.agent.trace[1], call_id: 'call_2', preview: ['Yaniv Leviathan'] }))
    await waitFor(() => expect(toolRows()[1]).toHaveClass('done'))
    expect(toolRows()[1].querySelector('.tool-status')).toHaveTextContent('→ 1 authors · 611 ms')
    expect(toolRows()[1].querySelector('.tool-preview')).toHaveTextContent('Yaniv Leviathan')
    expect(toolRows()[0].querySelector('.tool-status .fa-spin')).toBeInTheDocument()

    // Then the first, and step 2 starts
    stream.send(frames[6], frames[8])
    await waitFor(() => expect(timelineSteps()).toEqual(['Step 1: 2 tool calls', 'Step 2: reading the results']))
    expect(toolRows()[0].querySelector('.tool-status')).toHaveTextContent('→ 8 papers · 1,432 ms')
    expect(status()).toHaveTextContent('Step 2 started')

    // Step 2's calls (one fails), then the model writes the answer
    stream.send(...frames.slice(9, 17))
    await waitFor(() => expect(timelineSteps().at(-1)).toBe('Writing the answer'))
    expect(document.querySelector('.agent-timeline > li:last-child .fa-spin')).toBeInTheDocument()
    expect(toolRows()[3]).toHaveClass('error')
    expect(document.querySelector('.agent-card')).not.toBeInTheDocument()

    stream.send(frames[17])
    stream.end()
    await waitFor(() => expect(count()).toHaveTextContent('2 papers · found in 27.4 s'))
    expect(document.querySelector('.loading-card')).not.toBeInTheDocument()
    expect(document.querySelector('.agent-card')).toHaveTextContent(agentResult.summary)
    expect(document.querySelectorAll('.agent-card .trace li')).toHaveLength(4)
    expect(screen.getByRole('heading', { name: 'Researchers to know' })).toBeInTheDocument()
    expect(status()).toHaveTextContent('Agent finished: 2 papers')
    await waitFor(() => expect(count()).toHaveFocus())
    // Its top is in view already (jsdom lays nothing out: every box is at 0), so nothing scrolls
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled()
    expect(JSON.parse(sessionStorage.getItem(agentKey) ?? 'null')).toEqual({ ...agentResult, run_id: null })
    expect(calls).toHaveLength(1)
  })

  it('brings the answer into view when the reader had scrolled down the timeline', async () => {
    // The results start above the screen, where the reader left the top of a long timeline
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ top: -300 } as DOMRect)
    mockApi({ [STREAM]: () => sse(runFrames()) })
    renderPage(<ResultsRoute />, { route: agentUrl })
    await waitFor(() => expect(count()).toHaveFocus())
    const scrollIntoView = vi.mocked(Element.prototype.scrollIntoView)
    expect(scrollIntoView).toHaveBeenCalledTimes(1)
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start' })
    expect(scrollIntoView.mock.contexts[0]).toBe(count())
  })

  it('sends one stream request under StrictMode', async () => {
    const { calls } = mockApi({ [STREAM]: () => sse(runFrames()) })
    renderPage(<ResultsRoute />, { route: agentUrl })
    await waitFor(() => expect(count()).toHaveTextContent('2 papers'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toHaveLength(1)
  })

  it('renders a cached agent answer in the first commit, without running the agent again', async () => {
    sessionStorage.setItem(agentKey, JSON.stringify({ ...agentResult, run_id: null }))
    // Back keeps the reader's place, even where the results start above the screen
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({ top: -300 } as DOMRect)
    const { calls } = mockApi({})
    const commits: number[] = []
    renderPage(
      <>
        <ResultsRoute />
        <CommitProbe onCommit={(cards) => commits.push(cards)} />
      </>,
      { route: agentUrl },
    )
    expect(commits[0]).toBe(2)
    expect(document.querySelector('.agent-card')).toHaveTextContent(agentResult.summary)
    expect(document.querySelector('.loading-card')).not.toBeInTheDocument()
    expect(status()).not.toHaveTextContent('Agent finished')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(calls).toHaveLength(0)
    expect(Element.prototype.scrollIntoView).not.toHaveBeenCalled()
  })

  it('Cancel aborts the stream, and Run again starts a fresh one', async () => {
    const streams: ReturnType<typeof liveSse>[] = []
    const { calls } = mockApi({
      [STREAM]: () => {
        const stream = liveSse()
        streams.push(stream)
        return stream.response
      },
    })
    const { user } = renderPage(<ResultsRoute />, { route: agentUrl })
    await waitFor(() => expect(calls).toHaveLength(1))
    streams[0].send(...runFrames().slice(0, 6))
    await waitFor(() => expect(toolRows()).toHaveLength(2))

    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(await within(status()).findByRole('heading', { name: 'Search cancelled' })).toBeInTheDocument()
    expect(streams[0].cancelled).toBe(true)
    expect(document.querySelector('.loading-card')).not.toBeInTheDocument()
    expect(document.querySelector('details.timeline-partial')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Run again' }))
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(timelineSteps()).toEqual(['Starting the agent'])
    streams[1].send(...runFrames())
    streams[1].end()
    await waitFor(() => expect(count()).toHaveTextContent('2 papers'))
  })

  it('aborts the stream when the reader leaves the page', async () => {
    const stream = liveSse()
    const { calls } = mockApi({ [STREAM]: () => stream.response })
    const { unmount } = renderPage(<ResultsRoute />, { route: agentUrl })
    await waitFor(() => expect(calls).toHaveLength(1))
    stream.send(...runFrames().slice(0, 3))
    await waitFor(() => expect(timelineSteps()).toEqual(['Step 1: deciding what to search']))
    unmount()
    await waitFor(() => expect(stream.cancelled).toBe(true))
    expect(sessionStorage.getItem(agentKey)).toBeNull()
  })
})

describe('ResultsPage: coming Back from a paper', () => {
  const papers = [
    paper('W1', { title: 'Undated', citations: 50, abstract: 'An abstract long enough to be clamped.' }),
    paper('W2', { title: 'Old', publication_date: '2001-01-01', citations: 900, open_access: true }),
    paper('W3', { title: 'New', publication_date: '2024-05-01', citations: 5 }),
    paper('W4', { title: 'Mid', publication_date: '2015-03-01', citations: 120, abstract: 'Another long abstract.' }),
  ]

  it('keeps the sort, the filters, the open panel and expanded abstracts, without a request', async () => {
    // jsdom has no layout: make the three-line clamp cut every abstract off
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(140)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(66)
    const { calls } = mockApi({ 'POST /api/search': () => json(withPapers(papers)) })
    const { user, location } = renderPage(<ResultsAndPaper />, { route: searchUrl })
    await waitFor(() => expect(count()).toHaveTextContent('4 papers'))

    await user.selectOptions(screen.getByRole('combobox', { name: 'Sort by' }), 'Most cited')
    await user.click(screen.getByRole('button', { name: /Narrow down/ }))
    await user.type(screen.getByRole('spinbutton', { name: 'Min. citations' }), '10')
    expect(titles()).toEqual(['Old', 'Mid', 'Undated'])
    const mid = cards()[1]
    await user.click(within(mid).getByRole('button', { name: 'Show full abstract' }))

    await user.click(within(cards()[0]).getByRole('link', { name: 'Details' }))
    expect(location().pathname).toBe('/paper')
    await user.click(screen.getByRole('button', { name: 'Back to results' }))
    expect(location().pathname).toBe('/results')

    expect(screen.getByRole('combobox', { name: 'Sort by' })).toHaveValue('citations')
    expect(screen.getByRole('button', { name: /Narrow down/ })).toHaveAttribute('aria-expanded', 'true')
    expect(document.getElementById('refine-panel')).toBeVisible()
    expect(screen.getByRole('spinbutton', { name: 'Min. citations' })).toHaveValue(10)
    expect(titles()).toEqual(['Old', 'Mid', 'Undated'])
    expect(count()).toHaveTextContent('3 of 4 papers')
    expect(within(cards()[1]).getByRole('button', { name: 'Show less' })).toHaveAttribute('aria-expanded', 'true')
    expect(cards()[1].querySelector('.paper-abstract')).not.toHaveClass('clamped')
    expect(cards()[2].querySelector('.paper-abstract')).toHaveClass('clamped')
    expect(calls).toHaveLength(1)
  })

  it('keeps "How it searched" open', async () => {
    const { calls } = mockApi({ [STREAM]: () => sse(runFrames()) })
    const { user } = renderPage(<ResultsAndPaper />, { route: agentUrl })
    await waitFor(() => expect(count()).toHaveTextContent('2 papers'))
    const trace = () => document.querySelector('details.trace') as HTMLDetailsElement
    expect(trace().open).toBe(false)
    await user.click(screen.getByText('How it searched'))
    await waitFor(() => expect(trace().open).toBe(true))

    await user.click(within(cards()[0]).getByRole('link', { name: 'Details' }))
    await user.click(screen.getByRole('button', { name: 'Back to results' }))
    expect(trace().open).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it('starts a new search with the default view', async () => {
    mockApi({ 'POST /api/search': () => json(withPapers(papers)) })
    const { user, location } = renderPage(<ResultsAndPaper />, { route: searchUrl })
    await waitFor(() => expect(count()).toHaveTextContent('4 papers'))
    await user.selectOptions(screen.getByRole('combobox', { name: 'Sort by' }), 'Newest')

    const box = screen.getByRole('textbox', { name: "Describe the research you're looking for" })
    await user.clear(box)
    await user.type(box, 'graph neural networks{Enter}')
    expect(location().search).toBe(`?${new URLSearchParams({ q: 'graph neural networks' })}`)
    await waitFor(() => expect(count()).toHaveTextContent('4 papers'))
    expect(screen.getByRole('combobox', { name: 'Sort by' })).toHaveValue('relevance')
  })
})

describe('ResultsPage: a saved agent answer (run)', () => {
  afterEach(() => setCsrfToken(null))
  const runUrl = `/results?${new URLSearchParams({ q: QUERY, mode: 'agent', run: '12' })}`
  const ids = () => json({ status: 'success', saved: [] })
  const storedRun = () =>
    json({
      status: 'success',
      run: { id: 12, created_at: '2026-12-02T10:00:00+00:00', query: QUERY, result: { ...agentResult, run_id: 12 } },
    })

  it('shows the saved answer without running the agent, and Run again searches anew', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/agent-runs/:id': storedRun,
      [STREAM]: () => sse(runFrames()),
    })
    const { user, location } = renderPage(<ResultsRoute />, { route: runUrl, me: meGithub })
    await waitFor(() => expect(count()).toHaveTextContent('2 papers'))
    expect(document.querySelector('.agent-card')).toHaveTextContent(agentResult.summary)
    expect(document.querySelector('.run-note')).toHaveTextContent(/^From your history · Dec 2, 2026/)
    expect(calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual(['GET /api/agent-runs/12', 'GET /api/saved/ids'])
    // Not cached, and not a recent search: it came from the account
    expect(sessionStorage.getItem(resultCacheKey(new URL(runUrl, 'http://x').search))).toBeNull()

    await user.click(within(document.querySelector('.run-note') as HTMLElement).getByRole('button', { name: 'Run again' }))
    expect(location()).toMatchObject({ pathname: '/results', search: `?${new URLSearchParams({ q: QUERY, mode: 'agent' })}` })
  })

  it('Run again runs the agent even when this tab cached an answer for the search', async () => {
    // The answer this tab got when it ran the same search earlier
    const agentKey = resultCacheKey(`?${new URLSearchParams({ q: QUERY, mode: 'agent' })}`)
    sessionStorage.setItem(agentKey, JSON.stringify(agentResult))
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/agent-runs/:id': storedRun,
      [STREAM]: () => sse(runFrames()),
    })
    const { user } = renderPage(<ResultsRoute />, { route: runUrl, me: meGithub })
    await waitFor(() => expect(count()).toHaveTextContent('2 papers'))
    await user.click(within(document.querySelector('.run-note') as HTMLElement).getByRole('button', { name: 'Run again' }))
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/agent-search/stream')).toHaveLength(1))
    expect(calls.find((c) => c.path === '/api/agent-search/stream')?.method).toBe('POST')
  })

  it('says when the saved answer is gone (404), with Run again', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/agent-runs/:id': () => json({ status: 'error', message: 'Agent run not found', code: 'not_found' }, 404),
    })
    const { user, location } = renderPage(<ResultsRoute />, { route: runUrl, me: meGithub })
    expect(await screen.findByRole('heading', { name: 'This saved run is no longer available' })).toBeInTheDocument()
    expect(calls.some((c) => c.path === '/api/agent-search/stream')).toBe(false)
    await user.click(screen.getByRole('button', { name: 'Run again' }))
    expect(location().search).toBe(`?${new URLSearchParams({ q: QUERY, mode: 'agent' })}`)
  })

  it('asks a signed-out visitor to sign in, with Run again as the other way', async () => {
    const { calls } = mockApi({})
    renderPage(<ResultsRoute />, { route: runUrl, me: meSignedOut })
    expect(screen.getByRole('heading', { name: 'Sign in to open this saved agent run' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Continue with GitHub' })).toHaveAttribute(
      'href',
      `/api/auth/github/login?next=${encodeURIComponent(runUrl)}`,
    )
    expect(screen.getByRole('button', { name: 'Run again' })).toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls).toHaveLength(0)
  })

  it('says the answer is not available when the server offers no sign-in, or the run id is not one', async () => {
    const { calls } = mockApi({})
    const first = renderPage(<ResultsRoute />, { route: runUrl, me: meDisabled })
    expect(screen.getByRole('heading', { name: 'This saved run is no longer available' })).toBeInTheDocument()
    first.unmount()
    renderPage(<ResultsRoute />, { route: `/results?q=x&mode=agent&run=abc`, me: meGithub })
    expect(screen.getByRole('heading', { name: 'This saved run is no longer available' })).toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 10))
    // Never the agent: only the signed-in page's saved ids
    expect(calls.map((c) => c.path)).toEqual(['/api/saved/ids'])
  })

  it('shows the sign-in prompt when the session has ended', async () => {
    mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/agent-runs/:id': () => json({ status: 'error', message: 'Sign in to continue.', code: 'unauthenticated' }, 401),
      'GET /api/me': () => json(meSignedOut),
    })
    renderPage(<ResultsRoute />, { route: runUrl, me: meGithub })
    expect(await screen.findByRole('heading', { name: 'Sign in to open this saved agent run' })).toBeInTheDocument()
  })

  it("asks again for another account signed in meanwhile, and never shows the last one's answer", async () => {
    function CheckWhoIsSignedIn() {
      const { refresh } = useAuth()
      return (
        <button type="button" onClick={() => void refresh()}>
          Check
        </button>
      )
    }
    let asked = 0
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/me': () => json(meGoogle),
      // Ada's answer; Grace has no run 12
      'GET /api/agent-runs/:id': () =>
        ++asked === 1 ? storedRun() : json({ status: 'error', message: 'Agent run not found', code: 'not_found' }, 404),
    })
    const { user } = renderPage(
      <>
        <CheckWhoIsSignedIn />
        <ResultsRoute />
      </>,
      { route: runUrl, me: meGithub },
    )
    await waitFor(() => expect(count()).toHaveTextContent('2 papers'))
    await user.click(screen.getByRole('button', { name: 'Check' }))
    expect(await screen.findByRole('heading', { name: 'This saved run is no longer available' })).toBeInTheDocument()
    expect(count()).not.toBeInTheDocument()
    expect(calls.filter((c) => c.path === '/api/agent-runs/12')).toHaveLength(2)
  })

  it("keeps a signed-in user's searches out of this browser's recent searches", async () => {
    mockApi({ 'GET /api/saved/ids': ids, 'POST /api/search': () => json(searchResult) })
    renderPage(<ResultsRoute />, { route: searchUrl, me: meGithub })
    await waitFor(() => expect(count()).toHaveTextContent('3 papers'))
    expect(localStorage.getItem(STORAGE_KEYS.recent)).toBeNull()
  })
})
