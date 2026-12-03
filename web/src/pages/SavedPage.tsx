/**
 * /saved: the saved papers, to read, export as citations or BibTeX, or remove. They are the
 * account's when signed in, else this browser's; a signed-out visitor is asked to sign in.
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { api } from '../api/client'
import type { Paper, SavedPaper } from '../api/types'
import { Icon } from '../components/Icon'
import { ImportSavedBanner } from '../components/ImportSavedBanner'
import { PaperCard } from '../components/PaperCard'
import { ProviderButtons, SignInPrompt } from '../components/SignInPrompt'
import { StateMessage } from '../components/StateMessage'
import { copyText } from '../lib/clipboard'
import { formatBibtex, formatCitation, plural } from '../lib/format'
import { useApiEffect } from '../lib/useApiEffect'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { useAuth } from '../state/auth'
import { useSaved, type SavedMode } from '../state/saved'
import { useToast } from '../state/toast'

const INTRO: Record<SavedMode, string> = {
  local: 'Papers you bookmark are kept in this browser.',
  server: 'Papers you bookmark are saved to your account.',
  'signed-out': 'Sign in to save the papers you bookmark to your account.',
}

/** React keys for the list; a hand-edited store can repeat an id */
function keysOf(papers: Paper[]): string[] {
  const seen = new Map<string, number>()
  return papers.map((paper) => {
    const n = seen.get(paper.id) ?? 0
    seen.set(paper.id, n + 1)
    return n ? `${paper.id}#${n}` : paper.id
  })
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function SavedPage() {
  useDocumentTitle('Saved papers · LitFinder')
  const saved = useSaved()
  const { me } = useAuth()

  let body
  if (!saved.ready) body = <Skeleton />
  else if (saved.mode === 'server') body = <AccountPapers />
  else if (saved.mode === 'signed-out' && saved.localPapers.length === 0) {
    body = (
      <SignInPrompt
        providers={me?.providers ?? []}
        title="Sign in to save papers"
        text="Bookmark papers from any search to keep them in your account, then export them as citations or BibTeX."
      />
    )
  } else body = <BrowserPapers />

  return (
    <div className="container">
      <div className="page-title">
        <h1>Saved papers</h1>
        {saved.ready && <p>{INTRO[saved.mode]}</p>}
      </div>
      {body}
    </div>
  )
}

function Skeleton() {
  return (
    <div className="skeleton" aria-busy="true" style={{ marginTop: 18 }}>
      <div className="bar" style={{ width: '70%', height: 18 }} />
      <div className="bar" style={{ width: '40%' }} />
    </div>
  )
}

/** The papers saved in this browser (accounts off, or signed out) */
function BrowserPapers() {
  const saved = useSaved()
  const { me } = useAuth()
  const papers = saved.localPapers
  return (
    <>
      {saved.mode === 'signed-out' && (
        <div className="notice" role="note">
          <Icon name="fas fa-laptop" />
          <p>These papers are saved in this browser only. Sign in to keep them in your account.</p>
          <ProviderButtons providers={me?.providers ?? []} />
        </div>
      )}
      <PaperList papers={papers} keys={keysOf(papers)} confirmClear="Remove all saved papers?" />
    </>
  )
}

type ServerView = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'list'; papers: SavedPaper[] }

/** The signed-in user's saved papers */
function AccountPapers() {
  const saved = useSaved()
  const { handleAuthError } = useAuth()
  const [view, setView] = useState<ServerView>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useApiEffect(
    (signal) =>
      api.saved.list(signal).then(
        ({ papers }) => setView({ kind: 'list', papers }),
        (error: unknown) => {
          if (!signal.aborted && !handleAuthError(error)) setView({ kind: 'error', message: messageOf(error) })
        },
      ),
    [saved.version, attempt, handleAuthError],
  )

  let list
  if (view.kind === 'loading') list = <Skeleton />
  else if (view.kind === 'error') {
    list = (
      <StateMessage icon="fas fa-triangle-exclamation" title="Couldn't load your saved papers" text={view.message} kind="error">
        <button type="button" className="btn btn-ghost" onClick={() => setAttempt((n) => n + 1)}>
          <Icon name="fas fa-rotate-right" /> Try again
        </button>
      </StateMessage>
    )
  } else {
    // A paper unsaved on this page leaves the list at once, as in the browser's list
    const papers = (saved.synced ? view.papers.filter((p) => saved.isSaved(p.paper_id)) : view.papers).map((p) => p.paper)
    list = (
      <PaperList
        papers={papers}
        keys={papers.map((paper) => paper.id)}
        confirmClear="Remove all saved papers from your account? This can't be undone."
      />
    )
  }

  return (
    <>
      <ImportSavedBanner onSavedPage />
      {list}
    </>
  )
}

interface PaperListProps {
  papers: Paper[]
  keys: string[]
  confirmClear: string
}

/** The toolbar (copy all, clear all) and the cards, or the empty state */
function PaperList({ papers, keys, confirmClear }: PaperListProps) {
  const saved = useSaved()
  const toast = useToast()

  const copyAll = async (format: (paper: Paper) => string, done: string) => {
    toast((await copyText(papers.map(format).join('\n\n'))) ? done : "Couldn't copy to the clipboard")
  }

  // Clear all takes its toolbar (and the focused button) away: keyboard focus goes to the empty
  // list's link instead of the top of the document
  const emptyLink = useRef<HTMLAnchorElement>(null)
  const focusAfterClear = useRef(false)
  useLayoutEffect(() => {
    if (!focusAfterClear.current || papers.length > 0) return
    focusAfterClear.current = false
    const active = document.activeElement
    if (!active || active === document.body || active.id === 'main') emptyLink.current?.focus()
  }, [papers.length])

  const clearAll = () => {
    if (!window.confirm(confirmClear)) return
    focusAfterClear.current = true
    void saved.clear()
  }

  return (
    <>
      <div className="results-meta">
        <div className="count" id="saved-summary">
          {papers.length ? plural(papers.length, 'paper') : ''}
        </div>
        {papers.length > 0 && (
          <div className="toolbar" id="saved-toolbar">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              id="copy-all-bibtex"
              onClick={() => copyAll(formatBibtex, 'BibTeX for all saved papers copied')}
            >
              <Icon name="fas fa-code" /> Copy all as BibTeX
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              id="copy-all-citations"
              onClick={() => copyAll(formatCitation, 'Citations copied')}
            >
              <Icon name="far fa-copy" /> Copy all citations
            </button>
            <button type="button" className="btn btn-ghost btn-sm" id="clear-saved" onClick={clearAll}>
              <Icon name="far fa-trash-can" /> Clear all
            </button>
          </div>
        )}
      </div>
      <div className="paper-list" id="saved-list">
        {papers.length === 0 ? (
          <StateMessage
            icon="far fa-bookmark"
            title="Nothing saved yet"
            text="Click the bookmark on any search result to keep it here, then export your list as citations or BibTeX."
          >
            <Link ref={emptyLink} className="btn btn-primary" to="/">
              <Icon name="fas fa-magnifying-glass" /> Find papers
            </Link>
          </StateMessage>
        ) : (
          papers.map((paper, i) => <PaperCard key={keys[i]} paper={paper} linkState={{ paper }} />)
        )}
      </div>
    </>
  )
}
