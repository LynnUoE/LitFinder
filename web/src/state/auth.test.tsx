import { screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, setCsrfToken } from '../api/client'
import { meDisabled, meGithub, meSignedOut } from '../test/fixtures'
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
