/**
 * Who is signed in. GET /api/me, asked once on start, says whether this server offers sign-in, who
 * is signed in and their CSRF token, which the API client then sends with every write. Any failure
 * reads as "sign-in isn't available", so a server without accounts (or one that can't be reached)
 * leaves the app working as it does without them.
 *
 * The session cookie lasts 14 days from sign-in and is not renewed, so a signed-in page can find
 * the session gone: a library request then answers 401, and handleAuthError() shows the visitor as
 * signed out, on the page they are on, with sign-in on offer.
 *
 * Signing in again (in another tab, say) gives the session a new CSRF token, and this page's writes
 * are then refused (403 csrf): the API client asks this provider to check /api/me (once for any
 * number of refused writes at the same time) and sends the write again with the new token, if the
 * user it was sent for is still signed in. A write is never sent again into another account.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ApiError, api, setCsrfRecovery, setCsrfToken, signInUrl, type CsrfRecovery } from '../api/client'
import type { Me, Provider } from '../api/types'
import { SignInDialog } from '../components/SignInDialog'
import { isRecord } from '../lib/storage'
import { useApiEffect } from '../lib/useApiEffect'

/** What /api/me failing means: no sign-in on offer */
export const ACCOUNTS_OFF: Me = {
  status: 'success',
  accounts_enabled: false,
  providers: [],
  user: null,
  csrf_token: null,
}

/** After a 401, how long further ones only show the page signed out, without asking /api/me again */
const SESSION_CHECK_INTERVAL_MS = 30_000

export interface SignInRequest {
  /** A line under the title saying why sign-in is needed */
  reason?: string
  /** Called when the dialog is closed without signing in */
  onCancel?: () => void
}

export interface AuthState {
  /** null until /api/me answers */
  me: Me | null
  /** Resolves with the first answer of /api/me */
  ready: Promise<Me>
  /** Where a sign-in link goes: the provider, then back to `next` (a path on this site) */
  signInUrl(provider: Provider, next: string): string
  /** Sign out in this browser; throws ApiError when the server refuses */
  signOut(): Promise<void>
  /** Delete the account and everything saved in it; throws ApiError when the server refuses */
  deleteAccount(): Promise<void>
  /** Ask /api/me again */
  refresh(): Promise<Me>
  /**
   * Who is signed in as of the latest answer (null for nobody). Unlike `me`, which changes with the
   * next render, this changes the moment an answer arrives: code that is about to send a write for
   * a user checks it first
   */
  currentUserId(): number | null
  /**
   * For a failed account request: when the server said nobody is signed in (401) or sign-in is
   * off (503 accounts_disabled), show that and return true; false for any other error
   */
  handleAuthError(error: unknown): boolean
  /** Open the sign-in dialog */
  openSignIn(request?: SignInRequest): void
}

const AuthContext = createContext<AuthState | null>(null)

function isProvider(value: unknown): value is Provider {
  return value === 'github' || value === 'google'
}

/** /api/me's body, checked: a proxy's page or another server reads as no sign-in */
function isMe(value: unknown): value is Me {
  if (!isRecord(value) || typeof value.accounts_enabled !== 'boolean') return false
  if (!Array.isArray(value.providers) || !value.providers.every(isProvider)) return false
  const { user } = value
  if (user !== null && !(isRecord(user) && typeof user.id === 'number' && typeof user.name === 'string')) return false
  return value.csrf_token === null || typeof value.csrf_token === 'string'
}

/** A promise of /api/me's first answer, and its resolve */
function deferred(initial?: Me): { promise: Promise<Me>; resolve: (value: Me) => void } {
  let resolve!: (value: Me) => void
  const promise = new Promise<Me>((done) => {
    resolve = done
  })
  if (initial) resolve(initial)
  return { promise, resolve }
}

interface AuthProviderProps {
  children: ReactNode
  /** Start from this answer instead of asking /api/me (tests) */
  initialMe?: Me
}

export function AuthProvider({ children, initialMe }: AuthProviderProps) {
  const [me, setMe] = useState<Me | null>(() => {
    // Before any child can send a write
    if (initialMe) setCsrfToken(initialMe.csrf_token, initialMe.user?.id ?? null)
    return initialMe ?? null
  })
  // The latest answer, for callbacks that run between renders
  const latest = useRef<Me | null>(me)
  // Settled by the first answer (or at once with initialMe)
  const [firstAnswer] = useState(() => deferred(initialMe))
  const [dialog, setDialog] = useState<SignInRequest | null>(null)
  const lastSessionCheck = useRef(0)

  const apply = useCallback(
    (next: Me): Me => {
      latest.current = next
      setCsrfToken(next.csrf_token, next.user?.id ?? null)
      setMe(next)
      firstAnswer.resolve(next)
      return next
    },
    [firstAnswer],
  )

  /** Signed out, as the server now sees this browser */
  const signedOut = useCallback(() => {
    if (latest.current?.user) apply({ ...latest.current, user: null, csrf_token: null })
  }, [apply])

  useApiEffect(
    (signal) => {
      if (initialMe) return Promise.resolve()
      return api.me(signal).then(
        (body) => {
          apply(isMe(body) ? body : ACCOUNTS_OFF)
        },
        () => {
          if (!signal.aborted) apply(ACCOUNTS_OFF)
        },
      )
    },
    [initialMe, apply],
  )

  const refresh = useCallback(
    (): Promise<Me> =>
      api.me().then(
        (body) => apply(isMe(body) ? body : ACCOUNTS_OFF),
        // Can't tell right now: keep what is known (before the first answer: no sign-in)
        () => latest.current ?? apply(ACCOUNTS_OFF),
      ),
    [apply],
  )

  // A check started for a refused write, which writes refused meanwhile wait for too
  const recovering = useRef<Promise<Me> | null>(null)
  useEffect(() => {
    const recover: CsrfRecovery = (sentFor) => {
      if (!recovering.current) {
        // This is the session check a 401 right after would otherwise make
        lastSessionCheck.current = Date.now()
        recovering.current = refresh().finally(() => {
          recovering.current = null
        })
      }
      // Each write against the user it was sent for, not the user this page shows now: an
      // earlier check may already have switched the page to another account
      return recovering.current.then((now) => {
        if (!now.user) return 'signed-out' as const
        return sentFor !== null && now.user.id === sentFor ? ('retry' as const) : ('give-up' as const)
      })
    }
    setCsrfRecovery(recover)
    return () => setCsrfRecovery(null)
  }, [refresh])

  const signOut = useCallback(async () => {
    await api.logout()
    signedOut()
    await refresh()
  }, [refresh, signedOut])

  const deleteAccount = useCallback(async () => {
    await api.deleteAccount()
    signedOut()
    await refresh()
  }, [refresh, signedOut])

  const handleAuthError = useCallback(
    (error: unknown): boolean => {
      if (!(error instanceof ApiError)) return false
      const ended = error.status === 401
      const disabled = error.status === 503 && error.code === 'accounts_disabled'
      if (!ended && !disabled) return false
      // Show it at once, so no page asks again; then check with /api/me, but never in a loop
      if (ended) signedOut()
      else if (latest.current) apply({ ...ACCOUNTS_OFF })
      const now = Date.now()
      if (now - lastSessionCheck.current >= SESSION_CHECK_INTERVAL_MS) {
        lastSessionCheck.current = now
        void refresh()
      }
      return true
    },
    [apply, refresh, signedOut],
  )

  const openSignIn = useCallback((request: SignInRequest = {}) => setDialog(request), [])

  const currentUserId = useCallback((): number | null => latest.current?.user?.id ?? null, [])

  const closeDialog = useCallback(() => {
    dialog?.onCancel?.()
    setDialog(null)
  }, [dialog])

  const ready = firstAnswer.promise
  const value = useMemo<AuthState>(
    () => ({
      me,
      ready,
      signInUrl,
      signOut,
      deleteAccount,
      refresh,
      currentUserId,
      handleAuthError,
      openSignIn,
    }),
    [me, ready, signOut, deleteAccount, refresh, currentUserId, handleAuthError, openSignIn],
  )

  return (
    <AuthContext value={value}>
      {children}
      {dialog && me?.accounts_enabled && (
        <SignInDialog providers={me.providers} reason={dialog.reason} onClose={closeDialog} />
      )}
    </AuthContext>
  )
}

export function useAuth(): AuthState {
  const state = useContext(AuthContext)
  if (!state) throw new Error('useAuth needs an <AuthProvider> above it')
  return state
}
