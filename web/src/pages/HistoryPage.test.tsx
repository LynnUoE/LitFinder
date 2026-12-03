import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setCsrfToken } from '../api/client'
import type { HistoryEntry } from '../api/types'
import { Header } from '../components/Header'
import { historyEntry, meGithub, meGoogle, meSignedOut } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { HistoryPage } from './HistoryPage'

afterEach(() => {
  setCsrfToken(null)
})

const ids = () => json({ status: 'success', saved: [] })

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const rows = () => [...document.querySelectorAll('.history-row')] as HTMLElement[]
const queries = () => rows().map((row) => within(row).getAllByRole('link')[0].textContent)

/** 60 entries, newest first; the server pages them 50 at a time */
const entries: HistoryEntry[] = Array.from({ length: 60 }, (_, i) => historyEntry(60 - i, `query ${60 - i}`))

function server() {
  return mockApi({
    'GET /api/saved/ids': ids,
    'GET /api/history': ({ query }) => {
      const before = Number(query.get('before') ?? Infinity)
      const limit = Number(query.get('limit') ?? 50)
      const older = entries.filter((e) => e.id < before)
      const page = older.slice(0, limit)
      return json({ status: 'success', entries: page, next_before: older.length > limit ? page.at(-1)!.id : null })
    },
    'DELETE /api/history/:id': () => json({ status: 'success' }),
    'DELETE /api/history': () => json({ status: 'success', deleted: 60 }),
  })
}

describe('HistoryPage', () => {
  it('asks a signed-out visitor to sign in', () => {
    renderPage(<HistoryPage />, { route: '/history', me: meSignedOut })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Search history')
    expect(screen.getByRole('heading', { name: 'Sign in to keep a history of your searches' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Continue with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github/login?next=%2Fhistory',
    )
  })

  it('lists the searches newest first, and loads more with next_before', async () => {
    const { calls, fetch } = server()
    const { user } = renderPage(<HistoryPage />, { route: '/history', me: meGithub })
    await waitFor(() => expect(rows()).toHaveLength(50))
    expect(queries()[0]).toBe('query 60')
    expect(document.title).toBe('Search history · LitFinder')
    expect(calls.find((c) => c.path === '/api/history')?.query.toString()).toBe('limit=50')

    await user.click(screen.getByRole('button', { name: 'Load more' }))
    await waitFor(() => expect(rows()).toHaveLength(60))
    expect(calls.at(-1)?.query.toString()).toBe('limit=50&before=11')
    expect(queries().at(-1)).toBe('query 1')
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
    expect(fetch).toHaveBeenCalledTimes(3)
    // The button went: focus is on the first entry it loaded
    expect(within(rows()[50]).getByRole('link')).toHaveFocus()
  })

  it('links each search to its results, with its filters, and an agent search to its saved answer', async () => {
    mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/history': () =>
        json({
          status: 'success',
          next_before: null,
          entries: [
            historyEntry(3, 'who works on RAG?', { mode: 'agent', agent_run_id: 12, result_count: 1 }),
            historyEntry(2, 'graph neural networks', {
              filters: { from_year: 2019, to_year: 2024, publication_types: ['review'], open_access_only: true },
            }),
            historyEntry(1, 'old agent question', { mode: 'agent', agent_run_id: null }),
          ],
        }),
    })
    renderPage(<HistoryPage />, { route: '/history', me: meGithub })
    await waitFor(() => expect(rows()).toHaveLength(3))
    const [agent, pipeline, oldAgent] = rows()
    expect(within(agent).getByRole('link')).toHaveAttribute('href', '/results?q=who+works+on+RAG%3F&mode=agent&run=12')
    expect(agent).toHaveTextContent('1 paper')
    expect(agent).toHaveTextContent('Saved answer')
    expect(agent.querySelector('i.fa-wand-magic-sparkles')).not.toBeNull()
    expect(within(pipeline).getByRole('link')).toHaveAttribute(
      'href',
      '/results?q=graph+neural+networks&from=2019&to=2024&type=review&oa=1',
    )
    expect([...pipeline.querySelectorAll('.chip')].map((c) => c.textContent)).toEqual(['2019–2024', 'Review', 'Open access'])
    expect(pipeline).toHaveTextContent('20 papers')
    expect(pipeline.querySelector('i.fa-bolt')).not.toBeNull()
    expect(within(oldAgent).getByRole('link')).toHaveAttribute('href', '/results?q=old+agent+question&mode=agent')
    expect(oldAgent.querySelector('time')).toHaveAttribute('datetime', '2026-12-02T10:00:00+00:00')
  })

  it('deletes one search, with the CSRF token', async () => {
    const { calls } = server()
    const { user } = renderPage(<HistoryPage />, { route: '/history', me: meGithub })
    await waitFor(() => expect(rows()).toHaveLength(50))
    await user.click(within(rows()[0]).getByRole('button', { name: 'Delete "query 60" from history' }))
    await waitFor(() => expect(rows()).toHaveLength(49))
    expect(queries()[0]).toBe('query 59')
    // The row went with the focused button: the next row's takes focus
    expect(within(rows()[0]).getByRole('button', { name: 'Delete "query 59" from history' })).toHaveFocus()
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/history/60' })
    expect(calls.at(-1)?.headers.get('X-CSRF-Token')).toBe('test-csrf-token')
    expect(screen.getByRole('status')).toHaveTextContent('Deleted from history')
  })

  it('names each delete button with its search, cutting a long query short', async () => {
    const long = `${'graph neural networks '.repeat(4)}for drug discovery`
    mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/history': () =>
        json({ status: 'success', next_before: null, entries: [historyEntry(2, long), historyEntry(1, 'graphs')] }),
    })
    renderPage(<HistoryPage />, { route: '/history', me: meGithub })
    await waitFor(() => expect(rows()).toHaveLength(2))
    expect(within(rows()[0]).getByRole('button')).toHaveAccessibleName(`Delete "${long.slice(0, 60)}…" from history`)
    expect(within(rows()[1]).getByRole('button')).toHaveAccessibleName('Delete "graphs" from history')
  })

  it('keeps keyboard focus on the list through two quick deletes', async () => {
    const answers = new Map<string, ReturnType<typeof deferred<Response>>>([
      ['2', deferred<Response>()],
      ['1', deferred<Response>()],
    ])
    mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/history': () =>
        json({ status: 'success', next_before: null, entries: [historyEntry(2, 'second'), historyEntry(1, 'first')] }),
      'DELETE /api/history/:id': ({ params }) => answers.get(params.id)!.promise,
    })
    const { user } = renderPage(<HistoryPage />, { route: '/history', me: meGithub })
    await waitFor(() => expect(rows()).toHaveLength(2))
    await user.click(screen.getByRole('button', { name: 'Delete "second" from history' }))
    await user.click(screen.getByRole('button', { name: 'Delete "first" from history' }))
    answers.get('2')!.resolve(json({ status: 'success' }))
    await waitFor(() => expect(rows()).toHaveLength(1))
    answers.get('1')!.resolve(json({ status: 'success' }))
    await waitFor(() => expect(rows()).toHaveLength(0))
    // The list is empty: the heading takes focus, not the top of the document
    await waitFor(() => expect(screen.getByRole('heading', { level: 1, name: 'Search history' })).toHaveFocus())
  })

  it("starts again with the other account's history when another account turns out to be signed in", async () => {
    // Grace signed in in another tab; this page finds out when Ada's delete is refused
    let loads = 0
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/me': () => json(meGoogle),
      'GET /api/history': () => {
        loads += 1
        const entries = loads === 1 ? [historyEntry(2, 'ada private query'), historyEntry(1, 'another ada query')] : [historyEntry(5, 'grace query')]
        return json({ status: 'success', entries, next_before: null })
      },
      'DELETE /api/history/:id': () =>
        json({ status: 'error', code: 'csrf', message: "The request's security token is missing or out of date." }, 403),
    })
    const { user } = renderPage(
      <>
        <Header />
        <HistoryPage />
      </>,
      { route: '/history', me: meGithub },
    )
    await waitFor(() => expect(rows()).toHaveLength(2))
    await user.click(screen.getByRole('button', { name: 'Delete "ada private query" from history' }))
    expect(await screen.findByLabelText('Account: Grace Hopper')).toBeInTheDocument()
    await waitFor(() => expect(queries()).toEqual(['grace query']))
    expect(screen.queryByText('ada private query')).not.toBeInTheDocument()
    expect(calls.filter((c) => c.method === 'DELETE')).toHaveLength(1)
  })

  it('clears the history after confirming', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { calls } = server()
    const { user } = renderPage(<HistoryPage />, { route: '/history', me: meGithub })
    await user.click(await screen.findByRole('button', { name: 'Clear history' }))
    expect(confirm).toHaveBeenCalledWith('Delete your whole search history, including saved agent answers?')
    expect(await screen.findByRole('heading', { name: 'No searches yet' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 1, name: 'Search history' })).toHaveFocus()
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/history' })
    expect(screen.queryByRole('button', { name: 'Load more' })).not.toBeInTheDocument()
  })

  it('offers Try again when the history could not be loaded', async () => {
    let attempt = 0
    mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/history': () => {
        attempt += 1
        return attempt === 1
          ? json({ status: 'error', message: 'Accounts are temporarily unavailable. Please try again later.', code: 'unavailable' }, 503)
          : json({ status: 'success', entries: [historyEntry(1, 'graphs')], next_before: null })
      },
    })
    const { user } = renderPage(<HistoryPage />, { route: '/history', me: meGithub })
    expect(await screen.findByRole('heading', { name: "Couldn't load your history" })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(queries()).toEqual(['graphs']))
  })
})
