/**
 * Render a page or component the way the app does (StrictMode, a router, the toast, account and
 * saved-paper providers), at a given URL.
 */
import { render } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { StrictMode, type ReactElement } from 'react'
import { MemoryRouter, useLocation, type Location } from 'react-router'
import type { Me, Paper } from '../api/types'
import { STORAGE_KEYS, writeJson } from '../lib/storage'
import { AuthProvider } from '../state/auth'
import { SavedProvider } from '../state/saved'
import { ToastProvider } from '../state/toast'
import { meDisabled } from './fixtures'

export interface RenderPageOptions {
  /** The URL to start at, e.g. "/results?q=graph+neural+networks"; default "/" */
  route?: string
  /** Router state for the first entry, as <Link state> would pass it */
  state?: unknown
  /** Papers already saved in this browser (litfinder_saved), newest first */
  savedLocal?: Paper[]
  /**
   * What GET /api/me answered (default: sign-in not offered), or 'fetch' to let the app ask it
   * through the test's mockApi
   */
  me?: Me | 'fetch'
}

function LocationProbe({ onChange }: { onChange: (location: Location) => void }) {
  onChange(useLocation())
  return null
}

export function renderPage(ui: ReactElement, { route = '/', state, savedLocal, me = meDisabled }: RenderPageOptions = {}) {
  if (savedLocal) writeJson(STORAGE_KEYS.saved, savedLocal)
  let current: Location | undefined
  // userEvent.setup() swaps in its own clipboard; put back the setup.ts stub (and anything a
  // test already configured on it) so tests can assert on, or fail, navigator.clipboard.writeText
  const clipboard = navigator.clipboard
  const user = userEvent.setup()
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clipboard })
  const result = render(
    <StrictMode>
      <MemoryRouter initialEntries={[{ pathname: route.split('?')[0], search: searchOf(route), state }]}>
        <ToastProvider>
          <AuthProvider initialMe={me === 'fetch' ? undefined : me}>
            <SavedProvider>
              {ui}
              <LocationProbe onChange={(location) => (current = location)} />
            </SavedProvider>
          </AuthProvider>
        </ToastProvider>
      </MemoryRouter>
    </StrictMode>,
  )
  return {
    ...result,
    user,
    /** The router's current location, to check where a click navigated */
    location: (): Location => {
      if (!current) throw new Error('renderPage: the router has not rendered yet')
      return current
    },
  }
}

function searchOf(route: string): string {
  const index = route.indexOf('?')
  return index < 0 ? '' : route.slice(index)
}
