/**
 * "Collections" on a paper card (signed in): a popover with a checkbox per collection, and a box to
 * create one. Checking a collection saves the paper first if it isn't saved yet.
 *
 * While a change is on its way the controls ignore input instead of being disabled: disabling the
 * focused checkbox or box would drop keyboard focus out of the popover.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { ApiError, api } from '../api/client'
import type { Collection, Paper } from '../api/types'
import { useAuth } from '../state/auth'
import { useSaved } from '../state/saved'
import { useToast } from '../state/toast'
import { Icon } from './Icon'

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const byName = (a: Collection, b: Collection) =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.name.localeCompare(b.name) || a.id - b.id

export function CollectionPicker({ paper }: { paper: Paper }) {
  const saved = useSaved()
  const { handleAuthError } = useAuth()
  const toast = useToast()
  const details = useRef<HTMLDetailsElement>(null)
  const summary = useRef<HTMLElement>(null)
  const inputId = useId()
  const [open, setOpen] = useState(false)
  // Opens leftwards from the button when there isn't room for it on the right
  const [alignRight, setAlignRight] = useState(false)
  // The collections the paper is in; null until loaded
  const [members, setMembers] = useState<Set<number> | null>(null)
  const [busy, setBusy] = useState(false)
  const [problem, setProblem] = useState<string | null>(null)
  const [name, setName] = useState('')
  const collections = saved.collections

  /** Load the collections and the paper's memberships (each time the popover opens) */
  const load = () => {
    setProblem(null)
    setMembers(null)
    const savedId = saved.savedIdOf(paper.id)
    Promise.all([saved.loadCollections(), savedId ? api.saved.get(savedId) : Promise.resolve(null)]).then(
      ([, body]) => setMembers(new Set(body?.saved.collection_ids ?? [])),
      (error: unknown) => {
        // A paper unsaved elsewhere is in no collection
        if (error instanceof ApiError && error.status === 404) setMembers(new Set())
        else if (!handleAuthError(error)) setProblem(messageOf(error))
      },
    )
  }

  useEffect(() => {
    // An outside click, Escape, or focus moving out of the picker closes the popover; Escape puts
    // focus back on the button (listened for on the document, so it works wherever focus is)
    const element = details.current
    if (!element || !open) return
    const onPointerDown = (event: PointerEvent) => {
      if (element.contains(event.target as Node)) return
      // Keyboard focus was in the picker (on a checkbox, say): keep it on the button, unless the click
      // put it on something else (a click on the page itself focuses <main>). Without scrolling: the
      // reader may have scrolled far from the button, and the click was about where they are now
      const hadFocus = element.contains(document.activeElement)
      element.open = false
      if (!hadFocus) return
      setTimeout(() => {
        const active = document.activeElement
        if (!active || active === document.body || active.id === 'main' || element.contains(active)) {
          summary.current?.focus({ preventScroll: true })
        }
      }, 0)
    }
    const onFocusOut = (event: FocusEvent) => {
      // Tabbing to something outside. Not focus that just drops (a control inside is replaced), nor
      // focus that goes to an element around the picker: a click on a collection's name or other
      // text in the popover focuses <main> (Safari does that for a click on a box or button too).
      // A click outside is the pointerdown handler's
      const next = event.relatedTarget
      if (next instanceof Node && !element.contains(next) && !next.contains(element)) element.open = false
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || !element.open) return
      // Not when focus is somewhere else that Escape belongs to (another menu, a dialog)
      const active = document.activeElement
      if (active && active !== document.body && active.id !== 'main' && !element.contains(active)) return
      event.preventDefault()
      element.open = false
      summary.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    element.addEventListener('focusout', onFocusOut)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
      element.removeEventListener('focusout', onFocusOut)
    }
  }, [open])

  // One change at a time (a ref, so two quick clicks in one render can't both start one)
  const working = useRef(false)
  const begin = (): boolean => {
    if (working.current) return false
    working.current = true
    setBusy(true)
    setProblem(null)
    return true
  }
  const end = () => {
    working.current = false
    setBusy(false)
  }

  /** Put the paper in `collection` (saving it first if need be) or take it out */
  const changeMember = async (collection: Collection, member: boolean) => {
    try {
      const wasSaved = saved.isSaved(paper.id)
      if (member) {
        const savedId = await saved.ensureSaved(paper)
        if (savedId === null) return // ensureSaved has said why
        await api.collections.addPaper(collection.id, savedId)
        setMembers((current) => new Set(current).add(collection.id))
        toast(wasSaved ? `Added to "${collection.name}"` : `Saved and added to "${collection.name}"`)
      } else {
        const savedId = saved.savedIdOf(paper.id)
        if (savedId) await api.collections.removePaper(collection.id, savedId)
        setMembers((current) => {
          const next = new Set(current)
          next.delete(collection.id)
          return next
        })
        toast(`Removed from "${collection.name}"`)
      }
    } catch (error) {
      if (handleAuthError(error)) return
      if (error instanceof ApiError && error.status === 404) {
        // The collection (or the saved paper) was deleted elsewhere: start again from the server
        saved.updateCollections(null)
        load()
      }
      setProblem(messageOf(error))
    }
  }

  const setMember = async (collection: Collection, member: boolean) => {
    if (!begin()) return
    try {
      await changeMember(collection, member)
    } finally {
      end()
    }
  }

  // Creating waits for the list, so the new collection joins the whole list, not an empty one
  const canCreate = !busy && collections !== null && Boolean(name.trim())

  const create = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canCreate || !begin()) return
    try {
      let created: Collection
      try {
        created = (await api.collections.create(name)).collection
      } catch (error) {
        if (!handleAuthError(error)) setProblem(messageOf(error))
        return
      }
      setName('')
      // Into the list as it is now (another picker or page may have changed it meanwhile)
      saved.updateCollections((current) =>
        current ? [...current.filter((c) => c.id !== created.id), created].sort(byName) : null,
      )
      await changeMember(created, true)
    } finally {
      end()
    }
  }

  return (
    <details
      ref={details}
      className="collection-picker"
      onToggle={(event) => {
        const isOpen = event.currentTarget.open
        setOpen(isOpen)
        if (!isOpen) return
        const button = summary.current?.getBoundingClientRect()
        const room = document.documentElement.clientWidth
        // The popover's width: min(280px, 100vw - 48px), as in the CSS
        if (button && room) setAlignRight(button.left + Math.min(280, room - 48) > room - 16)
        load()
      }}
    >
      <summary ref={summary} className="btn btn-ghost btn-sm" aria-expanded={open}>
        <Icon name="far fa-folder" /> Collections
      </summary>
      <div className={alignRight ? 'collection-popover align-right' : 'collection-popover'}>
        {problem && (
          <p className="form-error" role="alert">
            <Icon name="fas fa-circle-exclamation" />
            <span>{problem}</span>
          </p>
        )}
        {open && (collections === null || members === null) && !problem ? (
          <p className="note">
            <Icon name="fas fa-circle-notch fa-spin" /> Loading…
          </p>
        ) : (
          collections !== null &&
          members !== null && (
            <fieldset className="collection-options" aria-busy={busy}>
              <legend className="sr-only">Collections for this paper</legend>
              {collections.length === 0 && <p className="note">No collections yet.</p>}
              {collections.map((collection) => (
                <label key={collection.id} className="check">
                  <input
                    type="checkbox"
                    checked={members.has(collection.id)}
                    onChange={(event) => void setMember(collection, event.target.checked)}
                    aria-disabled={busy}
                  />
                  {collection.name}
                </label>
              ))}
            </fieldset>
          )
        )}
        <form className="collection-new" onSubmit={(event) => void create(event)}>
          <label className="sr-only" htmlFor={inputId}>
            New collection
          </label>
          <input
            id={inputId}
            className="input"
            placeholder="New collection"
            maxLength={100}
            value={name}
            readOnly={busy}
            onChange={(event) => setName(event.target.value)}
          />
          <button type="submit" className="btn btn-ghost btn-sm" aria-disabled={!canCreate}>
            Add
          </button>
        </form>
      </div>
    </details>
  )
}
