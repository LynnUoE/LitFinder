import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { HealthResult } from '../api/types'
import { MODE_HELP } from '../components/SearchForm'
import { STORAGE_KEYS } from '../lib/storage'
import { setCsrfToken } from '../api/client'
import { historyEntry, meGithub, meSignedOut } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { HomePage } from './HomePage'

const health = (status: HealthResult['status']): HealthResult => ({
  status,
  timestamp: '2026-12-03T10:00:00',
  version: '1.0.0',
  checks: {
    llm: status === 'healthy' ? { status: 'not_checked' } : { status: 'invalid_key', checked_at: '2026-12-03T10:00:00', message: 'Incorrect API key provided' },
  },
  stats: { total_requests: 0, successful_requests: 0, failed_requests: 0, average_response_time: 0 },
  usage: null,
})

const healthy = () => mockApi({ 'GET /api/health_check': () => json(health('healthy')) })
const box = () => screen.getByRole('textbox', { name: "Describe the research you're looking for" })
const modeHelp = () => document.getElementById('mode-help')

describe('HomePage', () => {
  it('shows the hero, focuses the search box and checks the server once', async () => {
    const { calls } = healthy()
    renderPage(<HomePage />)
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Find the papers that actually matter')
    expect(document.title).toBe('LitFinder · Find research papers')
    expect(box()).toHaveFocus()
    expect(modeHelp()).toHaveTextContent(MODE_HELP.search)
    // Both modes with their steps, then the facts (no accounts on this server: nothing about signing in)
    const how = within(screen.getByRole('region', { name: 'How it works' }))
    expect(how.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Search',
      'Agent',
      '300M+ scholarly works',
      'No account needed',
      'Open source',
    ])
    expect(how.getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toEqual([
      'Understands your request',
      'Searches by meaning',
      'Ranks by meaning',
      'Runs the searches itself',
      'Reads and follows leads',
      'Looks up researchers',
      'Explains each pick',
    ])
    expect(how.queryByText(/Sign in to keep them/)).not.toBeInTheDocument()
    await waitFor(() => expect(calls).toHaveLength(1))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls).toHaveLength(1)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('fills the box from an example without searching, switching to agent mode for the agent example', async () => {
    healthy()
    const { user, location } = renderPage(<HomePage />)
    const examples = within(screen.getByRole('heading', { name: 'Try an example' }).parentElement!)
    expect(examples.getAllByRole('button')).toHaveLength(5)

    await user.click(examples.getByRole('button', { name: 'Microplastic pollution in freshwater ecosystems' }))
    expect(box()).toHaveValue('Microplastic pollution in freshwater ecosystems')
    expect(location().pathname).toBe('/')

    const agentExample = 'Who are the leading researchers on LLM hallucination detection, and what are their key papers?'
    await user.click(examples.getByRole('button', { name: agentExample }))
    expect(box()).toHaveValue(agentExample)
    expect(box()).toHaveFocus()
    expect(screen.getByRole('button', { name: 'Agent' })).toHaveAttribute('aria-pressed', 'true')
    expect(modeHelp()).toHaveTextContent(MODE_HELP.agent)
    expect(location().pathname).toBe('/')
  })

  it('updates the mode help when the mode changes', async () => {
    healthy()
    const { user } = renderPage(<HomePage />)
    await user.click(screen.getByRole('button', { name: 'Agent' }))
    expect(modeHelp()).toHaveTextContent(MODE_HELP.agent)
    await user.click(within(screen.getByRole('group', { name: 'Search mode' })).getByRole('button', { name: 'Search' }))
    expect(modeHelp()).toHaveTextContent(MODE_HELP.search)
  })

  it('lists recent searches from this browser; a chip reruns it and Clear empties the list', async () => {
    healthy()
    localStorage.setItem(
      STORAGE_KEYS.recent,
      JSON.stringify([
        { query: 'Who works on protein folding?', mode: 'agent' },
        { query: 'graph neural networks', mode: 'search' },
        { query: 42, mode: 'search' },
      ]),
    )
    const { user, location } = renderPage(<HomePage />)
    const recent = within(screen.getByRole('heading', { name: /Recent searches/ }).parentElement!)
    expect(recent.getAllByRole('button').map((b) => b.textContent?.trim())).toEqual([
      'Clear',
      'Who works on protein folding?',
      'graph neural networks',
    ])

    await user.click(recent.getByRole('button', { name: 'Who works on protein folding?' }))
    expect(location()).toMatchObject({ pathname: '/results', search: '?q=Who+works+on+protein+folding%3F&mode=agent' })
  })

  it('clears the recent searches', async () => {
    healthy()
    localStorage.setItem(STORAGE_KEYS.recent, JSON.stringify([{ query: 'graph neural networks', mode: 'search' }]))
    const { user } = renderPage(<HomePage />)
    await user.click(screen.getByRole('button', { name: 'Clear' }))
    expect(screen.queryByRole('heading', { name: /Recent searches/ })).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.recent) ?? 'null')).toEqual([])
  })

  it('has no recent searches block when nothing was searched', () => {
    healthy()
    renderPage(<HomePage />)
    expect(screen.queryByRole('heading', { name: /Recent searches/ })).not.toBeInTheDocument()
  })

  it('says when the server cannot be reached, until the visitor types', async () => {
    mockApi({ 'GET /api/health_check': () => Promise.reject(new TypeError('Failed to fetch')) })
    const { user } = renderPage(<HomePage />)
    expect(await screen.findByRole('alert')).toHaveTextContent("Can't reach the LitFinder server. Is the backend running?")
    await user.type(box(), 'g')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('still shows the server status when the visitor typed before the check failed', async () => {
    let fail = () => {}
    const { calls } = mockApi({
      'GET /api/health_check': () =>
        new Promise<Response>((_, reject) => {
          fail = () => reject(new TypeError('Failed to fetch'))
        }),
    })
    const { user } = renderPage(<HomePage />)
    await waitFor(() => expect(calls).toHaveLength(1))
    await user.type(box(), 'graph')
    fail()
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent("Can't reach the LitFinder server. Is the backend running?")
    expect(alert).toBeVisible()

    await user.type(box(), ' networks')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('says the server is unhealthy, not unreachable, when the health check answers 503', async () => {
    mockApi({ 'GET /api/health_check': () => json(health('unhealthy'), 503) })
    renderPage(<HomePage />)
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The LitFinder server is running but unhealthy (check its LLM key and database). Searches may fail.',
    )
  })

  it('treats a proxy error page as unreachable', async () => {
    mockApi({ 'GET /api/health_check': () => new Response('<h1>Bad Gateway</h1>', { status: 502 }) })
    renderPage(<HomePage />)
    expect(await screen.findByRole('alert')).toHaveTextContent("Can't reach the LitFinder server.")
  })
})

describe('HomePage: where accounts are on', () => {
  it('tells a signed-out visitor what signing in adds', () => {
    healthy()
    renderPage(<HomePage />, { me: meSignedOut })
    const fact = screen.getByRole('heading', { name: 'No account needed' }).parentElement!
    expect(fact).toHaveTextContent(
      'Search freely; papers you save stay in this browser. Sign in to keep them in collections, along with your search history.',
    )
  })
})

describe('HomePage: signed in', () => {
  afterEach(() => setCsrfToken(null))

  it("shows the account's newest distinct searches, with their filters and saved answers", async () => {
    localStorage.setItem(STORAGE_KEYS.recent, JSON.stringify([{ query: 'from this browser', mode: 'search' }]))
    const { calls } = mockApi({
      'GET /api/health_check': () => json(health('healthy')),
      'GET /api/saved/ids': () => json({ status: 'success', saved: [] }),
      'GET /api/history': () =>
        json({
          status: 'success',
          next_before: null,
          entries: [
            historyEntry(9, 'who works on RAG?', { mode: 'agent', agent_run_id: 4 }),
            historyEntry(8, 'graph neural networks', { filters: { from_year: 2019, open_access_only: true } }),
            historyEntry(7, 'graph neural networks', { filters: { open_access_only: true, from_year: 2019 } }),
            historyEntry(6, 'graph neural networks'),
            ...Array.from({ length: 8 }, (_, i) => historyEntry(5 - i, `older ${i}`)),
          ],
        }),
    })
    renderPage(<HomePage />, { me: meGithub })
    const block = await screen.findByRole('heading', { name: /Recent searches/ })
    const chips = within(block.parentElement!).getAllByRole('link').filter((a) => a.classList.contains('chip'))
    expect(chips.map((chip) => chip.textContent?.trim())).toEqual([
      'who works on RAG?',
      'graph neural networks · From 2019 · Open access',
      'graph neural networks',
      'older 0',
      'older 1',
      'older 2',
    ])
    expect(chips[0]).toHaveAttribute('href', '/results?q=who+works+on+RAG%3F&mode=agent&run=4')
    expect(chips[1]).toHaveAttribute('href', '/results?q=graph+neural+networks&from=2019&oa=1')
    expect(within(block).getByRole('link', { name: 'See all' })).toHaveAttribute('href', '/history')
    // The facts speak of the account, not of this browser
    expect(screen.getByRole('heading', { name: 'Kept in your account' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'No account needed' })).not.toBeInTheDocument()
    expect(screen.queryByText('from this browser')).not.toBeInTheDocument()
    expect(calls.find((c) => c.path === '/api/history')?.query.toString()).toBe('limit=30')
  })
})
