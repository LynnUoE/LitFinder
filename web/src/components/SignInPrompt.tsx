/**
 * Sign-in on a page: the provider buttons, and the prompt pages show a signed-out visitor where an
 * account is needed (collections, history, a saved agent answer).
 */
import type { ReactNode } from 'react'
import { useLocation } from 'react-router'
import { signInUrl } from '../api/client'
import type { Provider } from '../api/types'
import { Icon } from './Icon'

export const PROVIDERS: Record<Provider, { label: string; icon: string }> = {
  github: { label: 'GitHub', icon: 'fab fa-github' },
  google: { label: 'Google', icon: 'fab fa-google' },
}

/**
 * The page to come back to after signing in: its path and query, with letters outside ASCII
 * unescaped. The server comes back only to a path of at most 512 characters (else to the home page),
 * and an escaped CJK character takes 9 (%E5%9B%BE), so a results page for a long query in Chinese
 * would not fit; the server escapes them again when it sends the browser back.
 */
export function returnPath(pathname: string, search: string): string {
  return (pathname + search).replace(/(?:%[89a-f][0-9a-f])+/gi, (escaped) => {
    try {
      return decodeURIComponent(escaped)
    } catch {
      return escaped // Not UTF-8: left as it was
    }
  })
}

/** "Continue with GitHub", "Continue with Google": each signs in and comes back to this page */
export function ProviderButtons({ providers }: { providers: Provider[] }) {
  const location = useLocation()
  const next = returnPath(location.pathname, location.search)
  return (
    <div className="chip-row provider-buttons">
      {providers.map((provider) => (
        <a key={provider} className="btn btn-primary" href={signInUrl(provider, next)}>
          <Icon name={PROVIDERS[provider].icon} /> Continue with {PROVIDERS[provider].label}
        </a>
      ))}
    </div>
  )
}

interface SignInPromptProps {
  providers: Provider[]
  title: string
  text?: string
  /** More buttons after the provider buttons */
  children?: ReactNode
}

/** A page's signed-out state: why to sign in, and the provider buttons */
export function SignInPrompt({ providers, title, text, children }: SignInPromptProps) {
  return (
    <div className="state signin-prompt">
      <Icon name="fas fa-right-to-bracket big" />
      <h2>{title}</h2>
      <p>{text ?? 'Searching never needs an account. We only read your public profile.'}</p>
      <ProviderButtons providers={providers} />
      {children && <div className="chip-row signin-extra">{children}</div>}
    </div>
  )
}
