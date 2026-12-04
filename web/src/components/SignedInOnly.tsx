/**
 * The pages that need an account (collections, history): a placeholder until it is known who is
 * signed in, "Page not found" when this server doesn't offer sign-in, and a sign-in prompt for a
 * signed-out visitor. The page is keyed by the user, so when another account is signed in (found
 * out by a refused write, say) it starts again with that account's data, never showing the last one's.
 */
import { Fragment, type ReactNode } from 'react'
import type { Provider } from '../api/types'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { NotFoundPage } from '../pages/NotFoundPage'
import { useAuth } from '../state/auth'
import { SignInPrompt } from './SignInPrompt'

interface SignedInOnlyProps {
  /** The page's h1 and tab title for a signed-out visitor */
  title: string
  /** The sign-in prompt's title, e.g. "Sign in to keep a history of your searches" */
  prompt: string
  children: ReactNode
}

export function SignedInOnly({ title, prompt, children }: SignedInOnlyProps) {
  const { me } = useAuth()
  if (!me) return <div className="container page-title" aria-busy="true" />
  if (!me.accounts_enabled) return <NotFoundPage />
  if (!me.user) return <SignedOutPage title={title} prompt={prompt} providers={me.providers} />
  return <Fragment key={me.user.id}>{children}</Fragment>
}

function SignedOutPage({ title, prompt, providers }: { title: string; prompt: string; providers: Provider[] }) {
  useDocumentTitle(`${title} · LitFinder`)
  return (
    <div className="container">
      <div className="page-title">
        <h1>{title}</h1>
      </div>
      <SignInPrompt providers={providers} title={prompt} />
    </div>
  )
}
