/**
 * /collections: the signed-in user's collections of saved papers, to create, rename and delete.
 */
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { Link } from 'react-router'
import { api } from '../api/client'
import type { Collection } from '../api/types'
import { Icon } from '../components/Icon'
import { SignedInOnly } from '../components/SignedInOnly'
import { StateMessage } from '../components/StateMessage'
import { plural } from '../lib/format'
import { useApiEffect } from '../lib/useApiEffect'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { useAuth } from '../state/auth'
import { useSaved } from '../state/saved'
import { useToast } from '../state/toast'

export const COLLECTIONS_PROMPT = 'Sign in to group your saved papers into collections'

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function CollectionsPage() {
  return (
    <SignedInOnly title="Collections" prompt={COLLECTIONS_PROMPT}>
      <Collections />
    </SignedInOnly>
  )
}

type View = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'list'; collections: Collection[] }

/** A refusal's message, and where it shows: under the create form, or in the row being renamed */
type Problem = { message: string; row: number | null }

const byName = (a: Collection, b: Collection) =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name) || a.id - b.id

function Collections() {
  useDocumentTitle('Collections · LitFinder')
  const { handleAuthError } = useAuth()
  const { updateCollections } = useSaved()
  const toast = useToast()
  const [view, setView] = useState<View>({ kind: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [name, setName] = useState('')
  const [problem, setProblem] = useState<Problem | null>(null)
  const [busy, setBusy] = useState(false)
  const working = useRef(false)
  const createInput = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  // After a delete, the row whose link takes keyboard focus (its index), or -1 for the create box
  const focusAfterDelete = useRef<number | null>(null)

  useApiEffect(
    (signal) =>
      api.collections.list(signal).then(
        ({ collections }) => {
          setView({ kind: 'list', collections })
          updateCollections(collections)
        },
        (error: unknown) => {
          if (!signal.aborted && !handleAuthError(error)) setView({ kind: 'error', message: messageOf(error) })
        },
      ),
    [attempt, handleAuthError, updateCollections],
  )

  // A layout effect, so focus moves in the same commit that removes the row (see CollectionPage)
  useLayoutEffect(() => {
    // Once the list without the deleted row is on screen
    const index = focusAfterDelete.current
    if (index === null) return
    focusAfterDelete.current = null
    const links = list.current?.querySelectorAll<HTMLElement>('.collection-name a') ?? []
    const target = index >= 0 ? links[Math.min(index, links.length - 1)] : undefined
    ;(target ?? createInput.current)?.focus()
  }, [view])

  const listed = view.kind === 'list'
  const collections = listed ? view.collections : []

  /** The list after a change, shown here and in the collection pickers */
  const show = (edit: (current: Collection[]) => Collection[]) => {
    setView((current) => (current.kind === 'list' ? { kind: 'list', collections: edit(current.collections).sort(byName) } : current))
    updateCollections((current) => (current ? edit(current).sort(byName) : null))
  }

  /**
   * Run a change, one at a time; a refusal's message shows under the create form, or in `row`.
   * Controls ignore input meanwhile instead of being disabled, which would drop keyboard focus.
   */
  const change = async (action: () => Promise<void>, row: number | null = null): Promise<boolean> => {
    if (working.current) return false
    working.current = true
    setBusy(true)
    setProblem(null)
    try {
      await action()
      return true
    } catch (error) {
      if (!handleAuthError(error)) setProblem({ message: messageOf(error), row })
      return false
    } finally {
      working.current = false
      setBusy(false)
    }
  }

  // Creating waits for the list: after a failed load, the new collection would look like the only one
  const canCreate = listed && !busy && Boolean(name.trim())

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canCreate) return
    const done = await change(async () => {
      const { collection } = await api.collections.create(name)
      show((current) => [...current.filter((c) => c.id !== collection.id), collection])
      // The new row may be anywhere in the list, out of sight: say it
      toast(`Created "${collection.name}"`)
    })
    if (done) setName('')
  }

  const rename = (collection: Collection, newName: string) =>
    change(async () => {
      const { collection: renamed } = await api.collections.rename(collection.id, newName)
      show((current) => current.map((c) => (c.id === renamed.id ? renamed : c)))
    }, collection.id)

  const remove = async (collection: Collection) => {
    if (working.current) return
    if (!window.confirm(`Delete the collection "${collection.name}"? Its papers stay saved.`)) return
    const index = collections.findIndex((c) => c.id === collection.id)
    const done = await change(async () => {
      await api.collections.remove(collection.id)
      // The row (and its focused Delete button) goes: the next row's link takes focus
      focusAfterDelete.current = collections.length > 1 ? index : -1
      show((current) => current.filter((c) => c.id !== collection.id))
      toast(`Deleted "${collection.name}"`)
    })
    if (!done) focusAfterDelete.current = null
  }

  const createProblem = problem && problem.row === null ? problem.message : null
  return (
    <div className="container">
      <div className="page-title">
        <h1>Collections</h1>
        <p>Group your saved papers, and copy a whole collection as citations or BibTeX.</p>
      </div>
      <form className="collection-create" onSubmit={(event) => void create(event)}>
        <label className="sr-only" htmlFor="new-collection">
          Name of the new collection
        </label>
        <input
          ref={createInput}
          id="new-collection"
          className="input"
          placeholder="New collection, e.g. Chapter 2: related work"
          maxLength={100}
          value={name}
          readOnly={busy}
          aria-invalid={createProblem ? true : undefined}
          aria-describedby={createProblem ? 'new-collection-error' : undefined}
          onChange={(event) => setName(event.target.value)}
        />
        <button type="submit" className="btn btn-primary" aria-disabled={!canCreate}>
          <Icon name="fas fa-plus" /> Create
        </button>
      </form>
      {createProblem && (
        <div className="form-error" role="alert" id="new-collection-error">
          <Icon name="fas fa-circle-exclamation" />
          <span>{createProblem}</span>
        </div>
      )}
      <div className="collection-list" ref={list} aria-busy={view.kind === 'loading'}>
        {view.kind === 'loading' && (
          <div className="skeleton">
            <div className="bar" style={{ width: '40%' }} />
            <div className="bar" style={{ width: '25%' }} />
          </div>
        )}
        {view.kind === 'error' && (
          <StateMessage icon="fas fa-triangle-exclamation" title="Couldn't load your collections" text={view.message} kind="error">
            <button type="button" className="btn btn-ghost" onClick={() => setAttempt((n) => n + 1)}>
              <Icon name="fas fa-rotate-right" /> Try again
            </button>
          </StateMessage>
        )}
        {listed && collections.length === 0 && (
          <StateMessage
            icon="far fa-folder"
            title="No collections yet"
            text="Group saved papers, for example one collection per thesis chapter."
          />
        )}
        {collections.map((collection) => (
          <CollectionRow
            key={collection.id}
            collection={collection}
            busy={busy}
            problem={problem?.row === collection.id ? problem.message : null}
            onRename={(newName) => rename(collection, newName)}
            onDelete={() => void remove(collection)}
            onStopEditing={() => setProblem((current) => (current?.row === collection.id ? null : current))}
          />
        ))}
      </div>
    </div>
  )
}

interface CollectionRowProps {
  collection: Collection
  busy: boolean
  /** Why renaming it was refused */
  problem: string | null
  onRename: (name: string) => Promise<boolean>
  onDelete: () => void
  onStopEditing: () => void
}

function CollectionRow({ collection, busy, problem, onRename, onDelete, onStopEditing }: CollectionRowProps) {
  const [editing, setEditing] = useState<string | null>(null)
  const link = useRef<HTMLAnchorElement>(null)
  const renameButton = useRef<HTMLButtonElement>(null)
  // Where keyboard focus goes when the rename form closes: the link after a rename, else Rename
  const focusAfterEdit = useRef<'link' | 'rename' | null>(null)
  const errorId = `rename-${collection.id}-error`

  useEffect(() => {
    if (editing !== null || !focusAfterEdit.current) return
    ;(focusAfterEdit.current === 'link' ? link : renameButton).current?.focus()
    focusAfterEdit.current = null
  }, [editing])

  const stop = (focus: 'link' | 'rename') => {
    focusAfterEdit.current = focus
    setEditing(null)
    onStopEditing()
  }

  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (busy || editing === null || !editing.trim()) return
    if (editing.trim() === collection.name) stop('rename')
    else if (await onRename(editing)) stop('link')
  }

  return (
    <div className="panel collection-row">
      {editing === null ? (
        <>
          <div className="collection-name">
            <Link ref={link} to={`/collections/${collection.id}`}>
              <Icon name="far fa-folder" /> {collection.name}
            </Link>
            <span className="muted">{plural(collection.paper_count, 'paper')}</span>
          </div>
          <div className="toolbar">
            <button
              ref={renameButton}
              type="button"
              className="btn btn-ghost btn-sm"
              // Each row's buttons are named with its collection, so they can be told apart
              aria-label={`Rename ${collection.name}`}
              aria-disabled={busy}
              onClick={() => {
                if (!busy) setEditing(collection.name)
              }}
            >
              <Icon name="fas fa-pen" /> Rename
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-label={`Delete ${collection.name}`}
              aria-disabled={busy}
              onClick={onDelete}
            >
              <Icon name="far fa-trash-can" /> Delete
            </button>
          </div>
        </>
      ) : (
        <form className="collection-rename" onSubmit={(event) => void save(event)}>
          <label className="sr-only" htmlFor={`rename-${collection.id}`}>
            New name for {collection.name}
          </label>
          <input
            id={`rename-${collection.id}`}
            className="input"
            maxLength={100}
            value={editing}
            readOnly={busy}
            autoFocus
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? errorId : undefined}
            onChange={(event) => setEditing(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && !busy) stop('rename')
            }}
          />
          <button type="submit" className="btn btn-primary btn-sm" aria-disabled={busy || !editing.trim()}>
            Save
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-disabled={busy}
            onClick={() => {
              if (!busy) stop('rename')
            }}
          >
            Cancel
          </button>
          {problem && (
            <div className="form-error collection-rename-error" role="alert" id={errorId}>
              <Icon name="fas fa-circle-exclamation" />
              <span>{problem}</span>
            </div>
          )}
        </form>
      )}
    </div>
  )
}
