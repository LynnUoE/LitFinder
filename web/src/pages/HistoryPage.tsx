/**
 * /history: the signed-in user's searches, newest first. Each opens its results again; an agent
 * search opens its saved answer, without running the agent again.
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { ApiError, api } from '../api/client'
import type { HistoryEntry } from '../api/types'
import { Icon } from '../components/Icon'
import { SignedInOnly } from '../components/SignedInOnly'
import { StateMessage } from '../components/StateMessage'
import { plural, relativeTime } from '../lib/format'
import { filterChips, resultsUrl, searchFromHistory } from '../lib/searchParams'
import { useApiEffect } from '../lib/useApiEffect'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { useAuth } from '../state/auth'
import { useToast } from '../state/toast'

const PAGE_SIZE = 50

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function HistoryPage() {
  return (
    <SignedInOnly title="Search history" prompt="Sign in to keep a history of your searches">
      <History />
    </SignedInOnly>
  )
}

type View =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'list'; entries: HistoryEntry[]; nextBefore: number | null }

function History() {
  useDocumentTitle('Search history · LitFinder')
  const { handleAuthError } = useAuth()
  const toast = useToast()
  const [view, setView] = useState<View>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const list = useRef<HTMLUListElement>(null)
  // Where keyboard focus goes once the list has changed: the delete button of the row at this
  // index (after a delete), the link of the row at this index (after Load more), or the heading
  const focusNext = useRef<{ kind: 'delete' | 'link'; index: number } | 'heading' | null>(null)

  // A layout effect, so focus moves in the same commit that changes the list (see CollectionPage)
  useLayoutEffect(() => {
    const next = focusNext.current
    if (next === null) return
    focusNext.current = null
    if (next !== 'heading') {
      const selector = next.kind === 'delete' ? '.history-row > button' : '.history-query'
      const targets = list.current?.querySelectorAll<HTMLElement>(selector) ?? []
      const target = targets[Math.min(next.index, targets.length - 1)]
      if (target) {
        target.focus()
        return
      }
    }
    heading.current?.focus()
  }, [view])

  useApiEffect(
    (signal) =>
      api.history.list({ limit: PAGE_SIZE }, signal).then(
        ({ entries, next_before }) => setView({ kind: 'list', entries, nextBefore: next_before }),
        (error: unknown) => {
          if (!signal.aborted && !handleAuthError(error)) setView({ kind: 'error', message: messageOf(error) })
        },
      ),
    [attempt, handleAuthError],
  )

  if (view.kind !== 'list') {
    return (
      <div className="container">
        <div className="page-title">
          <h1 ref={heading} tabIndex={-1}>
            Search history
          </h1>
        </div>
        {view.kind === 'loading' ? (
          <div className="skeleton" aria-busy="true">
            <div className="bar" style={{ width: '70%' }} />
            <div className="bar" style={{ width: '45%' }} />
          </div>
        ) : (
          <StateMessage icon="fas fa-triangle-exclamation" title="Couldn't load your history" text={view.message} kind="error">
            <button type="button" className="btn btn-ghost" onClick={() => setAttempt((n) => n + 1)}>
              <Icon name="fas fa-rotate-right" /> Try again
            </button>
          </StateMessage>
        )}
      </div>
    )
  }

  const { entries, nextBefore } = view

  const loadMore = async () => {
    if (!nextBefore || loadingMore) return
    setLoadingMore(true)
    try {
      const page = await api.history.list({ limit: PAGE_SIZE, before: nextBefore })
      // The first new entry takes focus (the button may go: there may be nothing more to load)
      if (page.entries.length) focusNext.current = { kind: 'link', index: entries.length }
      setView((current) =>
        current.kind === 'list'
          ? { kind: 'list', entries: [...current.entries, ...page.entries], nextBefore: page.next_before }
          : current,
      )
    } catch (error) {
      if (!handleAuthError(error)) toast(messageOf(error))
    } finally {
      setLoadingMore(false)
    }
  }

  const remove = async (entry: HistoryEntry) => {
    try {
      await api.history.remove(entry.id)
    } catch (error) {
      if (handleAuthError(error)) return
      // Deleted elsewhere already: drop it here too
      if (!(error instanceof ApiError && error.status === 404)) {
        toast(messageOf(error))
        return
      }
    }
    // The row goes with its focused button: the next row's delete button takes focus
    const index = entries.findIndex((e) => e.id === entry.id)
    if (list.current?.contains(document.activeElement)) focusNext.current = entries.length > 1 ? { kind: 'delete', index } : 'heading'
    setView((current) =>
      current.kind === 'list' ? { ...current, entries: current.entries.filter((e) => e.id !== entry.id) } : current,
    )
    toast('Deleted from history')
  }

  const clearAll = async () => {
    if (!window.confirm('Delete your whole search history, including saved agent answers?')) return
    try {
      await api.history.clear()
      focusNext.current = 'heading'
      setView({ kind: 'list', entries: [], nextBefore: null })
      toast('History cleared')
    } catch (error) {
      if (!handleAuthError(error)) toast(messageOf(error))
    }
  }

  return (
    <div className="container">
      <div className="page-title">
        <h1 ref={heading} tabIndex={-1}>
          Search history
        </h1>
        <p>Your searches while signed in. Agent answers open as they were, without running the agent again.</p>
      </div>
      {entries.length > 0 && (
        <div className="results-meta">
          <div className="count" />
          <div className="toolbar">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void clearAll()}>
              <Icon name="far fa-trash-can" /> Clear history
            </button>
          </div>
        </div>
      )}
      {entries.length === 0 ? (
        <StateMessage
          icon="fas fa-clock-rotate-left"
          title="No searches yet"
          text="Searches you run while signed in appear here, so you can open them again."
        >
          <Link className="btn btn-primary" to="/">
            <Icon name="fas fa-magnifying-glass" /> Find papers
          </Link>
        </StateMessage>
      ) : (
        <ul className="history-list" ref={list}>
          {entries.map((entry) => (
            <HistoryRow key={entry.id} entry={entry} onDelete={() => void remove(entry)} />
          ))}
        </ul>
      )}
      {nextBefore && (
        <div className="chip-row" style={{ justifyContent: 'center', marginTop: 16 }}>
          {/* aria-disabled, not disabled: a disabled button would drop keyboard focus */}
          <button type="button" className="btn btn-ghost" aria-disabled={loadingMore} onClick={() => void loadMore()}>
            {loadingMore ? <Icon name="fas fa-circle-notch fa-spin" /> : <Icon name="fas fa-angles-down" />} Load more
          </button>
        </div>
      )}
    </div>
  )
}

function HistoryRow({ entry, onDelete }: { entry: HistoryEntry; onDelete: () => void }) {
  const agent = entry.mode === 'agent'
  const chips = agent ? [] : filterChips(entry.filters)
  const when = new Date(entry.created_at)
  // Named by its query, so each row's button has a name of its own
  const query = entry.query.length > 60 ? `${entry.query.slice(0, 60)}…` : entry.query
  return (
    <li className="history-row">
      <Icon name={agent ? 'fas fa-wand-magic-sparkles' : 'fas fa-bolt'} />
      <div className="history-main">
        <Link to={resultsUrl(searchFromHistory(entry))} className="history-query">
          {entry.query}
        </Link>
        <div className="history-meta">
          <span className="sr-only">{agent ? 'Agent search' : 'Fast search'}, </span>
          {chips.map((chip) => (
            <span key={chip} className="chip chip-static">
              {chip}
            </span>
          ))}
          <span>{plural(entry.result_count, 'paper')}</span>
          {agent && entry.agent_run_id !== null && <span>Saved answer</span>}
          <time dateTime={entry.created_at} title={Number.isNaN(when.getTime()) ? undefined : when.toLocaleString()}>
            {relativeTime(entry.created_at)}
          </time>
        </div>
      </div>
      <button
        type="button"
        className="btn btn-ghost btn-icon"
        aria-label={`Delete "${query}" from history`}
        title="Delete from history"
        onClick={onDelete}
      >
        <Icon name="fas fa-xmark" />
      </button>
    </li>
  )
}
