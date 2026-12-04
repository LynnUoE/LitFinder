/**
 * /collections/:id: one collection's papers, the most recently added first, to read, export or
 * take out of the collection (they stay saved).
 */
import { useLayoutEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router'
import { ApiError, api } from '../api/client'
import type { Collection, Paper, SavedPaper } from '../api/types'
import { Icon } from '../components/Icon'
import { PaperCard } from '../components/PaperCard'
import { SignedInOnly } from '../components/SignedInOnly'
import { StateMessage } from '../components/StateMessage'
import { copyText } from '../lib/clipboard'
import { formatBibtex, formatCitation, plural } from '../lib/format'
import { useApiEffect } from '../lib/useApiEffect'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { useAuth } from '../state/auth'
import { useSaved } from '../state/saved'
import { useToast } from '../state/toast'
import { COLLECTIONS_PROMPT } from './CollectionsPage'

/** A collection's page for each id: another collection is a fresh page */
export function CollectionRoute() {
  const { id = '' } = useParams()
  return <CollectionPage key={id} />
}

export function CollectionPage() {
  return (
    <SignedInOnly title="Collection" prompt={COLLECTIONS_PROMPT}>
      <CollectionView />
    </SignedInOnly>
  )
}

type View =
  | { kind: 'loading' }
  | { kind: 'missing' }
  | { kind: 'error'; message: string }
  | { kind: 'collection'; collection: Collection; papers: SavedPaper[] }

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

function CollectionView() {
  const params = useParams()
  const { handleAuthError } = useAuth()
  const saved = useSaved()
  const toast = useToast()
  // The page is keyed by the id, so it never changes while the page is mounted
  const [id] = useState(() => (/^[1-9][0-9]{0,17}$/.test(params.id ?? '') ? Number(params.id) : null))
  const [view, setView] = useState<View>(() => (id === null ? { kind: 'missing' } : { kind: 'loading' }))
  const [attempt, setAttempt] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  // After a paper is taken out, the card (by index) whose button takes keyboard focus
  const focusAfterRemove = useRef<number | null>(null)

  // A layout effect, so focus moves in the same commit that removes the card: a second removal that
  // finishes before a passive effect would run can't take this one's place first
  useLayoutEffect(() => {
    // Once the list without the paper is on screen: the next card's button, else the page's first link
    const index = focusAfterRemove.current
    if (index === null) return
    focusAfterRemove.current = null
    const buttons = list.current?.querySelectorAll<HTMLElement>('.paper .take-out') ?? []
    const target = buttons[Math.min(index, buttons.length - 1)] ?? list.current?.querySelector<HTMLElement>('a, button')
    target?.focus()
  }, [view])

  useDocumentTitle(view.kind === 'collection' ? `${view.collection.name} · LitFinder` : 'Collection · LitFinder')

  useApiEffect(
    (signal) => {
      if (id === null) return Promise.resolve()
      return api.collections.get(id, signal).then(
        ({ collection, papers }) => setView({ kind: 'collection', collection, papers }),
        (error: unknown) => {
          if (signal.aborted || handleAuthError(error)) return
          if (error instanceof ApiError && error.status === 404) setView({ kind: 'missing' })
          else setView({ kind: 'error', message: messageOf(error) })
        },
      )
    },
    [id, attempt, handleAuthError],
  )

  if (view.kind === 'loading') {
    return (
      <div className="container">
        <div className="page-title" aria-busy="true" />
        <div className="skeleton">
          <div className="bar" style={{ width: '60%', height: 18 }} />
          <div className="bar" style={{ width: '35%' }} />
        </div>
      </div>
    )
  }
  if (view.kind !== 'collection') {
    return (
      <div className="container" style={{ paddingTop: 22 }}>
        {view.kind === 'missing' ? (
          <StateMessage
            icon="far fa-folder-open"
            title="Collection not found"
            text="It may have been deleted. Your other collections are on the Collections page."
          >
            <Link className="btn btn-ghost" to="/collections">
              <Icon name="far fa-folder" /> All collections
            </Link>
          </StateMessage>
        ) : (
          <StateMessage icon="fas fa-triangle-exclamation" title="Couldn't load this collection" text={view.message} kind="error">
            <button type="button" className="btn btn-ghost" onClick={() => setAttempt((n) => n + 1)}>
              <Icon name="fas fa-rotate-right" /> Try again
            </button>
          </StateMessage>
        )}
      </div>
    )
  }

  const { collection } = view
  // Unsaving a paper takes it out of its collections too
  const papers = saved.synced ? view.papers.filter((p) => saved.isSaved(p.paper_id)) : view.papers
  const snapshots: Paper[] = papers.map((p) => p.paper)

  const copyAll = async (format: (paper: Paper) => string, done: string) => {
    toast((await copyText(snapshots.map(format).join('\n\n'))) ? done : "Couldn't copy to the clipboard")
  }

  const takeOut = async (member: SavedPaper) => {
    try {
      await api.collections.removePaper(collection.id, member.saved_id)
    } catch (error) {
      if (handleAuthError(error)) return
      // Already gone from the collection (or unsaved) elsewhere: drop it here too
      if (!(error instanceof ApiError && error.status === 404)) {
        toast(messageOf(error))
        return
      }
    }
    if (list.current?.contains(document.activeElement)) focusAfterRemove.current = papers.indexOf(member)
    // From the page as it is now: another removal may have finished meanwhile
    setView((current) => {
      if (current.kind !== 'collection' || !current.papers.some((p) => p.saved_id === member.saved_id)) return current
      return {
        kind: 'collection',
        collection: { ...current.collection, paper_count: Math.max(0, current.collection.paper_count - 1) },
        papers: current.papers.filter((p) => p.saved_id !== member.saved_id),
      }
    })
    toast(`Removed from "${collection.name}"`)
  }

  return (
    <div className="container">
      <Link className="back-link" to="/collections">
        <Icon name="fas fa-arrow-left" /> Collections
      </Link>
      <div className="page-title" style={{ paddingTop: 0 }}>
        <h1>{collection.name}</h1>
      </div>
      <div className="results-meta">
        <div className="count">{papers.length ? plural(papers.length, 'paper') : ''}</div>
        {papers.length > 0 && (
          <div className="toolbar">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => copyAll(formatBibtex, 'BibTeX for the collection copied')}
            >
              <Icon name="fas fa-code" /> Copy as BibTeX
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => copyAll(formatCitation, 'Citations copied')}>
              <Icon name="far fa-copy" /> Copy citations
            </button>
          </div>
        )}
      </div>
      <div className="paper-list" ref={list}>
        {papers.length === 0 ? (
          <StateMessage
            icon="far fa-folder-open"
            title="This collection is empty"
            text='Add saved papers to it with "Collections" on any paper.'
          >
            <Link className="btn btn-primary" to="/saved">
              <Icon name="far fa-bookmark" /> Saved papers
            </Link>
          </StateMessage>
        ) : (
          papers.map((member) => (
            <PaperCard
              key={member.saved_id}
              paper={member.paper}
              linkState={{ paper: member.paper }}
              collections={false}
              actions={
                <button type="button" className="btn btn-ghost btn-sm take-out" onClick={() => void takeOut(member)}>
                  <Icon name="fas fa-folder-minus" /> Remove from collection
                </button>
              }
            />
          ))
        )}
      </div>
    </div>
  )
}
