import { screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, setCsrfToken } from '../api/client'
import { collection, meDisabled, meGithub, meGoogle, meSignedOut } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { useAuth } from './auth'

afterEach(() => {
  setCsrfToken(null)
})

/** Shows what the provider knows, and runs a library request whose error it reports */
function Probe() {
  const auth = useAuth()
  const state = auth.me === null ? 'loading' : !auth.me.accounts_enabled ? 'off' : (auth.me.user?.name ?? 'signed out')
  return (
    <>
      <p data-testid="state">{state}</p>
      <button
        type="button"
        onClick={() => {
          api.saved.list().catch((error: unknown) => auth.handleAuthError(error))
        }}
      >
        Load saved
      </button>
      <button type="button" onClick={() => void api.saved.clear().catch(() => {})}>
        Clear saved
      </button>
    </>
  )
}

const state = () => screen.getByTestId('state')

const STALE_TOKEN = {
  status: 'error',
  code: 'csrf',
  message: "The request's security token is missing or out of date. Reload the page and try again.",
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/** How a request ended: 'sent', or the status it was refused with */
const outcome = (request: Promise<unknown>): Promise<string> =>
  request.then(
    () => 'sent',
    (error: unknown) => `refused ${(error as { status?: number }).status}`,
  )
const meCalls = (calls: { path: string }[]) => calls.filter((c) => c.path === '/api/me')

describe('AuthProvider', () => {
  it('asks /api/me once (also under StrictMode), then sends its CSRF token with writes', async () => {
    const { calls } = mockApi({
      'GET /api/me': () => json(meGithub),
      'DELETE /api/saved': () => json({ status: 'success', deleted: 0 }),
      'GET /api/saved/ids': () => json({ status: 'success', saved: [] }),
    })
    const { user } = renderPage(<Probe />, { me: 'fetch' })
    expect(state()).toHaveTextContent('loading')
    await waitFor(() => expect(state()).toHaveTextContent('Ada Lovelace'))
    expect(meCalls(calls)).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'Clear saved' }))
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true))
    expect(calls.find((c) => c.method === 'DELETE')?.headers.get('X-CSRF-Token')).toBe('test-csrf-token')
  })

  it('reads a failed or odd /api/me as "sign-in isn\'t available"', async () => {
    mockApi({ 'GET /api/me': () => json({ status: 'error', message: 'Internal server error' }, 500) })
    renderPage(<Probe />, { me: 'fetch' })
    await waitFor(() => expect(state()).toHaveTextContent('off'))
  })

  it('reads a body that is not /api/me\'s as no sign-in', async () => {
    mockApi({ 'GET /api/me': () => json({ status: 'success', hello: 'world' }) })
    renderPage(<Probe />, { me: 'fetch' })
    await waitFor(() => expect(state()).toHaveTextContent('off'))
  })

  it('shows a 401 from a library request as signed out, checks /api/me once, and never loops', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_000_000)
    const { calls } = mockApi({
      'GET /api/me': () => json(meSignedOut),
      'GET /api/saved': () => json({ status: 'error', message: 'Sign in to continue.', code: 'unauthenticated' }, 401),
      'GET /api/saved/ids': () => json({ status: 'success', saved: [] }),
    })
    const { user } = renderPage(<Probe />, { me: meGithub })
    expect(state()).toHaveTextContent('Ada Lovelace')

    await user.click(screen.getByRole('button', { name: 'Load saved' }))
    await waitFor(() => expect(state()).toHaveTextContent('signed out'))
    await waitFor(() => expect(meCalls(calls)).toHaveLength(1))

    // Another 401 right after only signs the page out; it doesn't ask /api/me again
    await user.click(screen.getByRole('button', { name: 'Load saved' }))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(meCalls(calls)).toHaveLength(1)
  })

  it('sends a refused write again for the same user, with the new token', async () => {
    const { calls } = mockApi({
      'GET /api/me': () => json({ ...meGithub, csrf_token: 'fresh-token' }),
      'GET /api/saved/ids': () => json({ status: 'success', saved: [] }),
      'DELETE /api/history': ({ headers }) =>
        headers.get('X-CSRF-Token') === 'fresh-token'
          ? json({ status: 'success', deleted: 0 })
          : json(STALE_TOKEN, 403),
    })
    renderPage(<Probe />, { me: meGithub })
    expect(await outcome(api.history.clear())).toBe('sent')
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.headers.get('X-CSRF-Token'))).toEqual([
      'test-csrf-token',
      'fresh-token',
    ])
  })

  it("never sends a write again into another account, even after an earlier check switched the page to it", async () => {
    // Ada's page; meanwhile Grace has signed in in another tab. Two of Ada's writes are refused, the
    // second only after the check for the first has shown Grace
    const held = deferred<Response>()
    const { calls } = mockApi({
      'GET /api/me': () => json(meGoogle),
      'GET /api/saved/ids': () => json({ status: 'success', saved: [] }),
      'DELETE /api/history': ({ headers }) =>
        headers.get('X-CSRF-Token') === 'test-csrf-token-2'
          ? json({ status: 'success', deleted: 3 })
          : json(STALE_TOKEN, 403),
      'POST /api/collections': ({ headers }) =>
        headers.get('X-CSRF-Token') === 'test-csrf-token-2'
          ? json({ status: 'success', collection: collection(9, 'Ada stuff') }, 201)
          : held.promise,
    })
    renderPage(<Probe />, { me: meGithub })
    const create = outcome(api.collections.create('Ada stuff'))
    const clear = outcome(api.history.clear())
    await waitFor(() => expect(state()).toHaveTextContent('Grace Hopper'))
    expect(await clear).toBe('refused 403')

    held.resolve(json(STALE_TOKEN, 403))
    expect(await create).toBe('refused 403')
    expect(calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path} ${c.headers.get('X-CSRF-Token')}`)).toEqual([
      'POST /api/collections test-csrf-token',
      'DELETE /api/history test-csrf-token',
    ])
  })

  it('turns sign-in off when the server says it is off', async () => {
    mockApi({
      'GET /api/me': () => json(meDisabled),
      'GET /api/saved': () =>
        json({ status: 'error', message: "Sign-in isn't set up on this server.", code: 'accounts_disabled' }, 503),
      'GET /api/saved/ids': () => json({ status: 'success', saved: [] }),
    })
    const { user } = renderPage(<Probe />, { me: meGithub })
    await user.click(screen.getByRole('button', { name: 'Load saved' }))
    await waitFor(() => expect(state()).toHaveTextContent('off'))
  })
})
