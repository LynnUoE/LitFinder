/**
 * The header's account area: "Sign in" for a signed-out visitor, or, once signed in, a menu with
 * who is signed in (and with which provider), Sign out and Delete account.
 */
import { useEffect, useRef, useState } from 'react'
import type { User } from '../api/types'
import { useAuth } from '../state/auth'
import { useToast } from '../state/toast'
import { Icon } from './Icon'
import { PROVIDERS } from './SignInPrompt'

/** "AL" for Ada Lovelace */
function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const letters = words.length > 1 ? [words[0], words[words.length - 1]] : words
  return letters.map((word) => [...word][0] ?? '').join('').toUpperCase() || '?'
}

/**
 * The avatar's URL if it is an https link on GitHub's or Google's avatar hosts (the only ones the
 * server passes on, and the only ones the page's CSP allows), else null
 */
export function avatarUrl(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    const { protocol, hostname } = new URL(url)
    const host = hostname.toLowerCase()
    if (protocol !== 'https:') return null
    return host === 'avatars.githubusercontent.com' || host.endsWith('.googleusercontent.com') ? url : null
  } catch {
    return null
  }
}

export function AccountArea() {
  const { me, openSignIn } = useAuth()
  const signIn = useRef<HTMLButtonElement>(null)
  const signedIn = Boolean(me?.user)
  const wasSignedIn = useRef(signedIn)

  useEffect(() => {
    // Signed out (the menu, and its focused button, are gone): keep keyboard focus here, on Sign in
    if (wasSignedIn.current && !signedIn) {
      const active = document.activeElement
      if (!active || active === document.body) signIn.current?.focus()
    }
    wasSignedIn.current = signedIn
  }, [signedIn])

  if (!me?.accounts_enabled) return null
  if (!me.user) {
    return (
      <div className="account">
        {/* Named by aria-label too: the label is hidden on narrow screens */}
        <button ref={signIn} type="button" className="btn btn-ghost btn-sm" aria-label="Sign in" onClick={() => openSignIn()}>
          <Icon name="fas fa-right-to-bracket" /> <span className="label">Sign in</span>
        </button>
      </div>
    )
  }
  return (
    <div className="account">
      <AccountMenu user={me.user} />
    </div>
  )
}

export function AccountMenu({ user }: { user: User }) {
  const { signOut, deleteAccount, handleAuthError } = useAuth()
  const toast = useToast()
  const menu = useRef<HTMLDetailsElement>(null)
  const [busy, setBusy] = useState(false)
  const avatar = avatarUrl(user.avatar_url)
  const provider = PROVIDERS[user.provider]?.label ?? user.provider

  useEffect(() => {
    // An outside click, Escape, or focus moving out of the menu closes it
    const element = menu.current
    if (!element) return
    const onPointerDown = (event: PointerEvent) => {
      if (element.open && !element.contains(event.target as Node)) element.open = false
    }
    const onFocusOut = (event: FocusEvent) => {
      // Tabbing (or clicking) to something outside; not focus that just drops (a click on its text)
      const next = event.relatedTarget
      if (element.open && next instanceof Node && !element.contains(next)) element.open = false
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || !element.open) return
      element.open = false
      element.querySelector('summary')?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown)
    element.addEventListener('keydown', onKeyDown)
    element.addEventListener('focusout', onFocusOut)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      element.removeEventListener('keydown', onKeyDown)
      element.removeEventListener('focusout', onFocusOut)
    }
  }, [])

  const run = async (action: () => Promise<void>, done: string) => {
    if (busy) return
    setBusy(true)
    try {
      await action()
      if (menu.current) menu.current.open = false
      toast(done)
    } catch (error) {
      // The session has ended (or sign-in was turned off): show the page signed out, and say why
      handleAuthError(error)
      toast(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const remove = () => {
    if (busy) return
    if (!window.confirm("Delete your account and everything saved in it? This can't be undone.")) return
    void run(deleteAccount, 'Your account was deleted')
  }

  return (
    <details className="account-menu" ref={menu}>
      <summary aria-label={`Account: ${user.name}`}>
        {avatar ? (
          <img className="avatar" src={avatar} alt="" referrerPolicy="no-referrer" width={28} height={28} />
        ) : (
          <span className="avatar avatar-initials" aria-hidden="true">
            {initialsOf(user.name)}
          </span>
        )}
        <span className="label account-name">{user.name}</span>
        <Icon name="fas fa-chevron-down account-caret" />
      </summary>
      <div className="account-panel">
        <p className="account-who">
          <strong>{user.name}</strong>
          <span>
            Signed in with {provider}
            {user.provider === 'github' && user.login ? ` (@${user.login})` : ''}
          </span>
        </p>
        {/* aria-disabled, not disabled: a disabled button would drop keyboard focus */}
        <button type="button" className="btn btn-ghost btn-sm" aria-disabled={busy} onClick={() => void run(signOut, 'Signed out')}>
          <Icon name="fas fa-right-from-bracket" /> Sign out
        </button>
        <button type="button" className="btn btn-ghost btn-sm account-delete" aria-disabled={busy} onClick={remove}>
          <Icon name="far fa-trash-can" /> Delete account…
        </button>
      </div>
    </details>
  )
}
