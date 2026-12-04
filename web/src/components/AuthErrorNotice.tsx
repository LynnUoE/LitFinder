/**
 * A failed sign-in comes back to /?auth_error=<reason>: say what went wrong, and take the parameter
 * out of the URL (replacing the entry, so Back and a reload don't show it again). The notice goes
 * with the next navigation.
 */
import { useEffect, useState } from 'react'
import { useLocation, useNavigate, useNavigationType } from 'react-router'
import { Icon } from './Icon'

export const AUTH_ERROR_MESSAGES: Record<string, string> = {
  denied: 'Sign-in was cancelled.',
  expired: 'Sign-in took too long or was started in another tab. Please try again.',
  state: 'Sign-in took too long or was started in another tab. Please try again.',
  provider: "The provider didn't confirm your sign-in. Please try again.",
  unavailable: "Sign-in isn't available right now.",
}

const FALLBACK = "Sign-in didn't work. Please try again."

export function AuthErrorNotice() {
  const location = useLocation()
  const navigationType = useNavigationType()
  const navigate = useNavigate()
  const code = new URLSearchParams(location.search).get('auth_error')
  const [notice, setNotice] = useState<string | null>(null)
  const [entry, setEntry] = useState<string | null>(null)

  // Follow the history entry while rendering (React's pattern for state that follows a prop): a
  // sign-in error shows; the entry that replaces it keeps it; any other navigation hides it
  if (entry !== location.key) {
    setEntry(location.key)
    if (code !== null) setNotice(Object.hasOwn(AUTH_ERROR_MESSAGES, code) ? AUTH_ERROR_MESSAGES[code] : FALLBACK)
    else if (navigationType !== 'REPLACE') setNotice(null)
  }

  useEffect(() => {
    if (code === null) return
    const rest = new URLSearchParams(location.search)
    rest.delete('auth_error')
    const search = rest.toString()
    navigate(
      { pathname: location.pathname, search: search ? `?${search}` : '', hash: location.hash },
      { replace: true, state: location.state },
    )
  }, [code, location, navigate])

  if (!notice) return null
  return (
    <div className="container layout-notice">
      <div className="form-error auth-error" role="alert">
        <Icon name="fas fa-circle-exclamation" />
        <span>{notice}</span>
        <button type="button" className="link-btn notice-close" aria-label="Dismiss" onClick={() => setNotice(null)}>
          <Icon name="fas fa-xmark" />
        </button>
      </div>
    </div>
  )
}
