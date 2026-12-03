import { act, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import App from '../App'
import { setCsrfToken } from '../api/client'
import type { Paper } from '../api/types'
import { Header } from '../components/Header'
import { PaperCard } from '../components/PaperCard'
import { STORAGE_KEYS } from '../lib/storage'
import { meGithub, meGoogle, meSignedOut, savedIdsOf, savedPaper, searchResult } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { useSaved } from './saved'

afterEach(() => {
  setCsrfToken(null)
})

const [speculative, , attention] = searchResult.results

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const bookmark = () => screen.getByRole('button', { name: /^(Save for later|Remove from saved)$/ })
const toast = () => screen.getByRole('status')
const pendingSave = (): Paper | null => JSON.parse(sessionStorage.getItem(STORAGE_KEYS.pendingSave) ?? 'null')

function SavedIdOf({ paper }: { paper: Paper }) {
  const saved = useSaved()
  return <p data-testid="saved-id">{String(saved.savedIdOf(paper.id) ?? 'none')}</p>
}

const STALE_TOKEN = {
  status: 'error',
  code: 'csrf',
  message: "The request's security token is missing or out of date. Reload the page and try again.",
}

describe('SavedProvider: signed in', () => {
  it('saves a paper picked before sign-in first, then loads the saved ids', async () => {
    sessionStorage.setItem(STORAGE_KEYS.pendingSave, JSON.stringify(attention))
    const stored = savedPaper(attention, 11)
    const { calls } = mockApi({
      'POST /api/saved': () => json({ status: 'success', saved: stored }, 201),
      'GET /api/saved/ids': () => json(savedIdsOf(stored)),
    })
    renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(bookmark()).toHaveAttribute('aria-pressed', 'true'))
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /api/saved', 'GET /api/saved/ids'])
    // Only the snapshot fields go to the server
    expect(calls[0].body).toEqual({ paper: stored.paper })
    expect(calls[0].headers.get('X-CSRF-Token')).toBe('test-csrf-token')
    expect(toast()).toHaveTextContent('Saved "Attention Is All You Need"')
    expect(pendingSave()).toBeNull()
  })

  it('shows a save at once, and undoes it with a toast when the server refuses', async () => {
    const response = deferred<Response>()
    mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'POST /api/saved': () => response.promise,
    })
    const { user } = renderPage(<PaperCard paper={speculative} />, { me: meGithub })
    await user.click(bookmark())
    expect(bookmark()).toHaveAttribute('aria-pressed', 'true')
    expect(toast()).toHaveTextContent('Saved')

    response.resolve(json({ status: 'error', message: 'Accounts are temporarily unavailable.', code: 'unavailable' }, 503))
    await waitFor(() => expect(bookmark()).toHaveAttribute('aria-pressed', 'false'))
    expect(toast()).toHaveTextContent("Couldn't update your saved papers. Try again.")
  })

  it("undoes only the refused paper, not another one's save in progress", async () => {
    const second = deferred<Response>()
    mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'POST /api/saved': ({ body }) =>
        (body as { paper: Paper }).paper.id === attention.id
          ? json({ status: 'error', message: 'Database error', code: 'unavailable' }, 503)
          : second.promise,
    })
    const { user } = renderPage(
      <>
        <PaperCard paper={speculative} />
        <PaperCard paper={attention} />
      </>,
      { me: meGithub },
    )
    const [first, last] = screen.getAllByRole('button', { name: 'Save for later' })
    await user.click(first)
    await user.click(last)
    await waitFor(() => expect(last).toHaveAttribute('aria-pressed', 'false'))
    expect(first).toHaveAttribute('aria-pressed', 'true')
    second.resolve(json({ status: 'success', saved: savedPaper(speculative, 2) }, 201))
    await waitFor(() => expect(first).toHaveAttribute('aria-pressed', 'true'))
  })

  it('removes a saved paper by its saved_id, and puts it back when the server refuses', async () => {
    const stored = savedPaper(attention, 4)
    const response = deferred<Response>()
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf(stored)),
      'DELETE /api/saved/:id': () => response.promise,
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(bookmark()).toHaveAttribute('aria-pressed', 'true'))
    await user.click(bookmark())
    expect(bookmark()).toHaveAttribute('aria-pressed', 'false')
    response.resolve(json({ status: 'error', message: 'Database error', code: 'unavailable' }, 503))
    await waitFor(() => expect(bookmark()).toHaveAttribute('aria-pressed', 'true'))
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/saved/4' })
    expect(toast()).toHaveTextContent("Couldn't update your saved papers. Try again.")
  })

  it('removes a paper saved a moment ago once its save has answered', async () => {
    const response = deferred<Response>()
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'POST /api/saved': () => response.promise,
      'DELETE /api/saved/:id': () => json({ status: 'success' }),
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(calls).toHaveLength(1))
    await user.click(bookmark())
    await user.click(bookmark())
    expect(bookmark()).toHaveAttribute('aria-pressed', 'false')
    response.resolve(json({ status: 'success', saved: savedPaper(attention, 21) }, 201))
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/saved/21' }))
    expect(bookmark()).toHaveAttribute('aria-pressed', 'false')
  })

  it("says the server's message at the 2,000-paper limit", async () => {
    mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'POST /api/saved': () =>
        json({ status: 'error', message: 'You can save up to 2,000 papers. Remove some to save more.', code: 'limit' }, 409),
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await user.click(bookmark())
    await waitFor(() => expect(toast()).toHaveTextContent('You can save up to 2,000 papers. Remove some to save more.'))
    expect(bookmark()).toHaveAttribute('aria-pressed', 'false')
  })
})

describe('SavedProvider: quick changes', () => {
  it("knows the last save's saved_id after save, unsave and save again before the first answer", async () => {
    const first = deferred<Response>()
    let posts = 0
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'POST /api/saved': () =>
        ++posts === 1 ? first.promise : json({ status: 'success', saved: savedPaper(attention, 22) }, 201),
      'DELETE /api/saved/:id': () => json({ status: 'success' }),
    })
    const { user } = renderPage(
      <>
        <PaperCard paper={attention} />
        <SavedIdOf paper={attention} />
      </>,
      { me: meGithub },
    )
    await waitFor(() => expect(calls).toHaveLength(1))
    await user.click(bookmark())
    await user.click(bookmark())
    await user.click(bookmark())
    first.resolve(json({ status: 'success', saved: savedPaper(attention, 21) }, 201))
    await waitFor(() => expect(screen.getByTestId('saved-id')).toHaveTextContent('22'))
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/saved/ids',
      'POST /api/saved',
      'DELETE /api/saved/21',
      'POST /api/saved',
    ])
    expect(bookmark()).toHaveAttribute('aria-pressed', 'true')
  })
})

describe('SavedProvider: signed in again in another tab (a new CSRF token)', () => {
  it('renews the token from /api/me and sends the save once more', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'GET /api/me': () => json({ ...meGithub, csrf_token: 'fresh-token' }),
      'POST /api/saved': ({ headers }) =>
        headers.get('X-CSRF-Token') === 'fresh-token'
          ? json({ status: 'success', saved: savedPaper(attention, 9) }, 201)
          : json(STALE_TOKEN, 403),
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(calls).toHaveLength(1))
    await user.click(bookmark())
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2))
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'GET /api/saved/ids',
      'POST /api/saved',
      'GET /api/me',
      'POST /api/saved',
    ])
    expect(calls.at(-1)?.headers.get('X-CSRF-Token')).toBe('fresh-token')
    expect(bookmark()).toHaveAttribute('aria-pressed', 'true')
  })

  it("sends it once more only, then undoes it with the server's message", async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'GET /api/me': () => json({ ...meGithub, csrf_token: 'fresh-token' }),
      'POST /api/saved': () => json(STALE_TOKEN, 403),
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(calls).toHaveLength(1))
    await user.click(bookmark())
    await waitFor(() => expect(toast()).toHaveTextContent(STALE_TOKEN.message))
    expect(bookmark()).toHaveAttribute('aria-pressed', 'false')
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(2)
    expect(calls.filter((c) => c.path === '/api/me')).toHaveLength(1)
  })

  it("doesn't send it again into another account signed in meanwhile, and shows that account", async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'GET /api/me': () => json(meGoogle),
      'POST /api/saved': () => json(STALE_TOKEN, 403),
    })
    const { user } = renderPage(
      <>
        <Header />
        <PaperCard paper={attention} />
      </>,
      { me: meGithub },
    )
    expect(screen.getByLabelText('Account: Ada Lovelace')).toBeInTheDocument()
    await waitFor(() => expect(calls).toHaveLength(1))
    await user.click(bookmark())
    expect(await screen.findByLabelText('Account: Grace Hopper')).toBeInTheDocument()
    await waitFor(() => expect(calls.filter((c) => c.path === '/api/saved/ids')).toHaveLength(2))
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    expect(bookmark()).toHaveAttribute('aria-pressed', 'false')
  })

  it("drops a change queued behind a refused one once another account is signed in", async () => {
    // Remove, then save again at once: the save waits for the removal, which is refused because
    // Grace has signed in in another tab. Its recovery shows Grace, and the save must not go to her
    const stored = savedPaper(attention, 7)
    const refused = deferred<Response>()
    let idLoads = 0
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(++idLoads === 1 ? savedIdsOf(stored) : savedIdsOf()),
      'GET /api/me': () => json(meGoogle),
      'DELETE /api/saved/:id': () => refused.promise,
      'POST /api/saved': () => json({ status: 'success', saved: savedPaper(attention, 8) }, 201),
    })
    const { user } = renderPage(
      <>
        <Header />
        <PaperCard paper={attention} />
      </>,
      { me: meGithub },
    )
    await waitFor(() => expect(bookmark()).toHaveAttribute('aria-pressed', 'true'))
    await user.click(bookmark())
    await user.click(bookmark())
    refused.resolve(json(STALE_TOKEN, 403))
    expect(await screen.findByLabelText('Account: Grace Hopper')).toBeInTheDocument()
    await waitFor(() => expect(idLoads).toBe(2))
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0)
    expect(bookmark()).toHaveAttribute('aria-pressed', 'false')
  })

  it('shows the page signed out when nobody is signed in any more', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'GET /api/me': () => json(meSignedOut),
      'POST /api/saved': () => json(STALE_TOKEN, 403),
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(calls).toHaveLength(1))
    await user.click(bookmark())
    const dialog = await screen.findByRole('dialog', { name: 'Sign in to LitFinder' })
    expect(dialog).toHaveTextContent('Your sign-in has expired. Sign in again to save this paper.')
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
    expect(calls.filter((c) => c.path === '/api/me')).toHaveLength(1)
  })
})

describe('SavedProvider: the session ends', () => {
  it('shows the page signed out, offers sign-in where the reader is, and keeps the paper to save', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'POST /api/saved': () => json({ status: 'error', message: 'Sign in to continue.', code: 'unauthenticated' }, 401),
      'GET /api/me': () => json(meSignedOut),
    })
    const { user } = renderPage(
      <>
        <App />
        <PaperCard paper={attention} />
      </>,
      { route: '/saved', me: meGithub },
    )
    expect(screen.getByRole('link', { name: 'History' })).toBeInTheDocument()
    const card = screen.getAllByRole('article').at(-1) as HTMLElement
    await user.click(within(card).getByRole('button', { name: 'Save for later' }))

    const dialog = await screen.findByRole('dialog', { name: 'Sign in to LitFinder' })
    expect(dialog).toHaveTextContent('Your sign-in has expired. Sign in again to save this paper.')
    expect(within(dialog).getByRole('link', { name: 'Continue with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github/login?next=%2Fsaved',
    )
    expect(screen.queryByRole('link', { name: 'History' })).not.toBeInTheDocument()
    expect(pendingSave()).toMatchObject({ id: attention.id })
    expect(calls.filter((c) => c.path === '/api/me')).toHaveLength(1)
  })
})

describe('SavedProvider: signed out', () => {
  it('asks to sign in to save, keeps the paper to save after sign-in, and forgets it on Cancel', async () => {
    const { user } = renderPage(<PaperCard paper={attention} />, { route: '/results?q=attention', me: meSignedOut })
    await user.click(bookmark())
    const dialog = screen.getByRole('dialog', { name: 'Sign in to LitFinder' })
    expect(dialog).toHaveAccessibleDescription('Sign in to save papers to your account.')
    expect(within(dialog).getByRole('link', { name: 'Continue with Google' })).toHaveAttribute(
      'href',
      '/api/auth/google/login?next=%2Fresults%3Fq%3Dattention',
    )
    expect(bookmark()).toHaveAttribute('aria-pressed', 'false')
    expect(pendingSave()).toMatchObject({ id: attention.id, title: 'Attention Is All You Need' })
    expect(pendingSave()).not.toHaveProperty('relevance_score')

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(pendingSave()).toBeNull()
  })

  it('forgets a paper picked before a sign-in that came back signed out (cancelled at the provider)', async () => {
    sessionStorage.setItem(STORAGE_KEYS.pendingSave, JSON.stringify(attention))
    mockApi({ 'GET /api/health_check': () => json({ status: 'healthy', checks: {} }) })
    renderPage(<App />, { route: '/?auth_error=denied', me: meSignedOut })
    await screen.findByText('Sign-in was cancelled.')
    await waitFor(() => expect(pendingSave()).toBeNull())
  })

  it('stays open when a close event queued before it reopened arrives (StrictMode remounts it)', async () => {
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meSignedOut })
    await user.click(bookmark())
    const dialog = screen.getByRole('dialog', { name: 'Sign in to LitFinder' }) as HTMLDialogElement
    act(() => {
      dialog.dispatchEvent(new Event('close'))
    })
    expect(screen.getByRole('dialog', { name: 'Sign in to LitFinder' })).toBe(dialog)
    expect(pendingSave()).toMatchObject({ id: attention.id })
  })

  it('still removes a paper saved in this browser before', async () => {
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meSignedOut, savedLocal: [attention] })
    expect(bookmark()).toHaveAttribute('aria-pressed', 'true')
    await user.click(bookmark())
    expect(bookmark()).toHaveAttribute('aria-pressed', 'false')
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.saved) ?? 'null')).toEqual([])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
