/**
 * Saved papers, in one of three modes:
 *
 *   local       sign-in isn't available: papers live in this browser's localStorage under
 *               `litfinder_saved`, newest first, in the format the multi-page app used, and other
 *               tabs pick up changes through the `storage` event
 *   server      signed in: papers are saved to the account. GET /api/saved/ids gives the bookmark
 *               states and the header count; a toggle shows at once and is undone, with a toast,
 *               if the server refuses it
 *   signed-out  sign-in is available but nobody is signed in: papers saved in this browser earlier
 *               can still be listed, exported and removed, and saving a paper asks to sign in
 *               first (the paper is saved right after)
 *
 * Papers left in the browser are offered for import into the account once signed in (importLocal).
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { ApiError, api } from '../api/client'
import type { Collection, Me, Paper } from '../api/types'
import { IMPORT_LIMITS, chunkForImport } from '../lib/batches'
import { cleanTitle } from '../lib/format'
import { STORAGE_KEYS, isPaper, readJson, readList, removeItem, writeJson } from '../lib/storage'
import { useApiEffect } from '../lib/useApiEffect'
import { useAuth } from './auth'
import { useToast } from './toast'

export type SavedMode = 'local' | 'server' | 'signed-out'

export type ToggleOutcome = 'saved' | 'removed' | 'needs-sign-in'

/** What importLocal did, summed over its requests */
export interface ImportSummary {
  imported: number
  duplicates: number
  invalid: number
  overLimit: number
  /** Papers still in this browser afterwards */
  left: number
  /** Why a request failed, if one did (the batches after it weren't sent) */
  error: Error | null
}

export interface SavedState {
  mode: SavedMode
  /** False until it is known who is signed in and, when someone is, which papers they saved */
  ready: boolean
  /** Signed in and the account's saved papers are known (their loading didn't fail) */
  synced: boolean
  /** How many papers are saved (the header badge): the account's, or this browser's */
  count: number
  /** Papers saved in this browser, newest first */
  localPapers: Paper[]
  isSaved(paperId: string): boolean
  /** The account's id for a saved paper, once the server has confirmed it */
  savedIdOf(paperId: string): number | undefined
  /** Save the paper, or remove it if it is already saved */
  toggle(paper: Paper): Promise<ToggleOutcome>
  /** The saved paper's saved_id, saving it first if need be (server mode); null if it couldn't be saved */
  ensureSaved(paper: Paper): Promise<number | null>
  /** Remove every saved paper (the account's, or this browser's) */
  clear(): Promise<void>
  /**
   * Move the papers saved in this browser into the account. One import runs at a time: while one
   * runs, this returns it
   */
  importLocal(): Promise<ImportSummary>
  /** The import running now: papers sent so far (through the current request) of all of them */
  importing: { sent: number; total: number } | null
  /** Remove the papers saved in this browser */
  discardLocal(): void
  /** The import offer was answered ("Not now", or an import) in this tab */
  importDismissed: boolean
  dismissImport(): void
  /** Changes when the account's papers change all at once (an import, Clear all), so lists reload */
  version: number
  /** The account's collections, once loaded (for the collection picker) */
  collections: Collection[] | null
  loadCollections(): Promise<Collection[]>
  /**
   * A page changed the collections: the new list, or null to load it again when next needed; or a
   * function of the list as it is then (null while it isn't loaded)
   */
  updateCollections(change: Collection[] | null | ((current: Collection[] | null) => Collection[] | null)): void
}

const SavedContext = createContext<SavedState | null>(null)

const readLocal = (): Paper[] => readList(STORAGE_KEYS.saved, isPaper)

const isTrue = (value: unknown): value is boolean => value === true

const FAILED = "Couldn't update your saved papers. Try again."

/** The toast for a refused change: the server's own words when they say what to do */
const failedMessage = (error: unknown): string =>
  error instanceof ApiError && (error.code === 'limit' || error.code === 'csrf') ? error.message : FAILED

/** What a paper saved in this browser keeps: everything but the search-specific fields, plus when it was saved */
function localSnapshot(paper: Paper): Paper {
  const kept: Paper = { ...paper, saved_at: new Date().toISOString() }
  delete kept.agent_reason
  delete kept.relevance_score
  delete kept.topic_matches
  return kept
}

/** The fields the server keeps of a saved paper (plus saved_at, which an import reads) */
function serverSnapshot(paper: Paper): Paper {
  const { id, title, authors, publication_date, journal, abstract, doi, url, citations, open_access, type, saved_at } =
    paper
  const kept: Paper = { id, title, authors, publication_date, journal, abstract, doi, url, citations, open_access, type }
  if (saved_at) kept.saved_at = saved_at
  return kept
}

function modeOf(me: Me | null): SavedMode {
  if (me?.user) return 'server'
  return me?.accounts_enabled ? 'signed-out' : 'local'
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** The account's saved papers as this page knows them: paper id → saved_id (0 while a save is on its way) */
interface Account {
  userId: number | null
  ids: Map<string, number>
  /** Loading the ids has finished; `synced` if it succeeded */
  loaded: boolean
  synced: boolean
  collections: Collection[] | null
}

const NO_ACCOUNT: Account = { userId: null, ids: new Map(), loaded: false, synced: false, collections: null }

export function SavedProvider({ children }: { children: ReactNode }) {
  const auth = useAuth()
  const toast = useToast()
  const { me, handleAuthError, openSignIn, currentUserId, ready: authReady } = auth
  const mode = modeOf(me)
  const userId = me?.user?.id ?? null

  // ------------------------------------------------------------ this browser's papers

  const [papers, setPapers] = useState<Paper[]>(readLocal)
  // The list as of the last change, so two quick toggles never work from a stale render
  const latestLocal = useRef(papers)

  const commitLocal = useCallback((next: Paper[]) => {
    latestLocal.current = next
    setPapers(next)
    // A failed write (storage blocked or full) still updates this page; it just won't persist
    writeJson(STORAGE_KEYS.saved, next)
  }, [])

  useEffect(() => {
    // Another tab saved or removed a paper (a null key means that tab cleared its storage)
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== STORAGE_KEYS.saved) return
      const next = readLocal()
      latestLocal.current = next
      setPapers(next)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const [importDismissed, setImportDismissed] = useState(() =>
    readJson(STORAGE_KEYS.importDismissed, false, isTrue, 'session'),
  )
  const dismissImport = useCallback(() => {
    writeJson(STORAGE_KEYS.importDismissed, true, 'session')
    setImportDismissed(true)
  }, [])

  useEffect(() => {
    // A paper picked before leaving to sign in is kept for the page the sign-in comes back to. A
    // page that starts signed out (the sign-in failed or was cancelled at the provider, or the
    // visitor came back without it) forgets it, so a later, unrelated sign-in doesn't save it
    void authReady.then((first) => {
      if (first.accounts_enabled && !first.user) removeItem(STORAGE_KEYS.pendingSave, 'session')
    })
  }, [authReady])

  // ------------------------------------------------------------ the account's papers

  const [account, setAccount] = useState<Account>(NO_ACCOUNT)
  const latestAccount = useRef(account)
  // What the server has confirmed: paper id → saved_id
  const confirmed = useRef(new Map<string, number>())
  // Each paper's saves and removals, one after another
  const queues = useRef(new Map<string, Promise<void>>())
  const [version, setVersion] = useState(0)

  /**
   * Whether `owner` is still the user this page shows and the one signed in. The page's account
   * changes a render after sign-in state does, so a change queued meanwhile checks both: when
   * another account has just been signed in (its CSRF token is already in use), it is dropped
   */
  const stillSignedIn = useCallback(
    (owner: number | null) => owner !== null && latestAccount.current.userId === owner && currentUserId() === owner,
    [currentUserId],
  )
  /** Whether no account but `owner` has been signed in since (nobody at all is fine: the error says so) */
  const noOtherAccount = useCallback(
    (owner: number | null) => latestAccount.current.userId === owner && (currentUserId() ?? owner) === owner,
    [currentUserId],
  )

  const updateAccount = useCallback((change: (current: Account) => Account) => {
    const next = change(latestAccount.current)
    latestAccount.current = next
    setAccount(next)
  }, [])

  const setIds = useCallback(
    (change: (ids: Map<string, number>) => Map<string, number>) =>
      updateAccount((current) => ({ ...current, ids: change(current.ids) })),
    [updateAccount],
  )

  /** Show the paper as the server last confirmed it */
  const showConfirmed = useCallback(
    (paperId: string) =>
      setIds((ids) => {
        const next = new Map(ids)
        const savedId = confirmed.current.get(paperId)
        if (savedId === undefined) next.delete(paperId)
        else next.set(paperId, savedId)
        return next
      }),
    [setIds],
  )

  useApiEffect(
    (signal) => {
      if (userId === null) return Promise.resolve()
      confirmed.current = new Map()
      queues.current = new Map()
      updateAccount(() => ({ ...NO_ACCOUNT, userId }))
      const pending = readJson<Paper | null>(STORAGE_KEYS.pendingSave, null, isPaper, 'session')
      // A paper the visitor tried to save before signing in is saved first
      const savePending: Promise<void> = pending
        ? api.saved.save(serverSnapshot(pending)).then(
            () => {
              const title = cleanTitle(pending.title)
              toast(`Saved "${title.length > 60 ? `${title.slice(0, 60)}…` : title}"`)
              removeItem(STORAGE_KEYS.pendingSave, 'session')
            },
            (error: unknown) => {
              if (signal.aborted) return
              removeItem(STORAGE_KEYS.pendingSave, 'session')
              if (!handleAuthError(error)) toast(messageOf(error))
            },
          )
        : Promise.resolve()
      return savePending
        .then(() => (signal.aborted ? null : api.saved.ids(signal)))
        .then(
          (body) => {
            if (!body) return
            confirmed.current = new Map(body.saved.map(({ paper_id, saved_id }) => [paper_id, saved_id]))
            updateAccount((current) => ({ ...current, ids: new Map(confirmed.current), loaded: true, synced: true }))
          },
          (error: unknown) => {
            if (signal.aborted || handleAuthError(error)) return
            // Bookmarks show as not saved; saving one still works (the server keeps one copy)
            updateAccount((current) => ({ ...current, loaded: true }))
          },
        )
    },
    [userId, handleAuthError, toast, updateAccount],
  )

  /** Run `op` after the paper's earlier saves and removals; `fail` handles its error */
  const enqueue = useCallback(
    (paperId: string, op: () => Promise<void>, fail: (error: unknown, last: boolean) => void): Promise<void> => {
      const previous = queues.current.get(paperId) ?? Promise.resolve()
      const run: Promise<void> = previous.then(op).then(
        () => {},
        (error: unknown) => fail(error, queues.current.get(paperId) === run),
      )
      queues.current.set(paperId, run)
      void run.finally(() => {
        if (queues.current.get(paperId) === run) queues.current.delete(paperId)
      })
      return run
    },
    [],
  )

  const toggleOnServer = useCallback(
    (paper: Paper): ToggleOutcome => {
      const owner = latestAccount.current.userId
      const wasSaved = latestAccount.current.ids.has(paper.id)
      setIds((ids) => {
        const next = new Map(ids)
        if (wasSaved) next.delete(paper.id)
        else next.set(paper.id, 0)
        return next
      })
      const op = async () => {
        if (!stillSignedIn(owner)) return // Signed out, or into another account, meanwhile
        if (wasSaved) {
          const savedId = confirmed.current.get(paper.id)
          if (savedId === undefined) return // Its save failed, so there is nothing to remove
          try {
            await api.saved.remove(savedId)
          } catch (error) {
            // Already removed (in another tab, say): that is what was asked for
            if (!(error instanceof ApiError && error.status === 404)) throw error
          }
          confirmed.current.delete(paper.id)
          // Saved again meanwhile: its id comes with that save
          setIds((ids) => (ids.get(paper.id) === savedId ? new Map(ids).set(paper.id, 0) : ids))
        } else {
          const { saved } = await api.saved.save(serverSnapshot(paper))
          confirmed.current.set(paper.id, saved.saved_id)
          // Unless the reader has removed it again meanwhile (the paper's changes run in order, so
          // the last save's id is the one that stays)
          setIds((ids) => (ids.has(paper.id) ? new Map(ids).set(paper.id, saved.saved_id) : ids))
        }
      }
      void enqueue(paper.id, op, (error, last) => {
        if (!noOtherAccount(owner)) return
        if (last) showConfirmed(paper.id)
        if (handleAuthError(error)) {
          if (!wasSaved) {
            // Saved as soon as they sign in again
            writeJson(STORAGE_KEYS.pendingSave, serverSnapshot(paper), 'session')
            openSignIn({
              reason: 'Your sign-in has expired. Sign in again to save this paper.',
              onCancel: () => removeItem(STORAGE_KEYS.pendingSave, 'session'),
            })
          }
        } else {
          toast(failedMessage(error))
        }
      })
      return wasSaved ? 'removed' : 'saved'
    },
    [enqueue, handleAuthError, noOtherAccount, openSignIn, setIds, showConfirmed, stillSignedIn, toast],
  )

  const toggle = useCallback(
    async (paper: Paper): Promise<ToggleOutcome> => {
      const current = modeOf(me ?? (await authReady))
      if (current === 'server') return toggleOnServer(paper)
      const local = latestLocal.current
      if (local.some((p) => p.id === paper.id)) {
        commitLocal(local.filter((p) => p.id !== paper.id))
        return 'removed'
      }
      if (current === 'local') {
        commitLocal([localSnapshot(paper), ...local])
        return 'saved'
      }
      // Signed out: save it to the account right after sign-in
      writeJson(STORAGE_KEYS.pendingSave, serverSnapshot(paper), 'session')
      openSignIn({
        reason: 'Sign in to save papers to your account.',
        onCancel: () => removeItem(STORAGE_KEYS.pendingSave, 'session'),
      })
      return 'needs-sign-in'
    },
    [me, authReady, toggleOnServer, commitLocal, openSignIn],
  )

  const ensureSaved = useCallback(
    async (paper: Paper): Promise<number | null> => {
      if (!latestAccount.current.ids.has(paper.id)) toggleOnServer(paper)
      await (queues.current.get(paper.id) ?? Promise.resolve())
      return confirmed.current.get(paper.id) ?? null
    },
    [toggleOnServer],
  )

  const clear = useCallback(async () => {
    if (mode !== 'server') {
      commitLocal([])
      return
    }
    try {
      await api.saved.clear()
      confirmed.current = new Map()
      setIds(() => new Map())
      setVersion((n) => n + 1)
    } catch (error) {
      if (!handleAuthError(error)) toast(failedMessage(error))
    }
  }, [mode, commitLocal, setIds, handleAuthError, toast])

  const discardLocal = useCallback(() => commitLocal([]), [commitLocal])

  const [importing, setImporting] = useState<{ sent: number; total: number } | null>(null)
  const runningImport = useRef<Promise<ImportSummary> | null>(null)

  const runImport = useCallback(
    async (): Promise<ImportSummary> => {
      const owner = latestAccount.current.userId
      const local = latestLocal.current
      const batches = chunkForImport(local.map(serverSnapshot), IMPORT_LIMITS)
      const summary: ImportSummary = { imported: 0, duplicates: 0, invalid: 0, overLimit: 0, left: local.length, error: null }
      let sent = 0
      for (const batch of batches) {
        // Into the account the import started for only (signed out, a batch is refused with a 401)
        if (!noOtherAccount(owner)) {
          summary.error = new Error('Another account was signed in meanwhile, so the import stopped.')
          break
        }
        sent += batch.length
        setImporting({ sent, total: local.length })
        try {
          const counts = await api.saved.importPapers(batch)
          summary.imported += counts.imported
          summary.duplicates += counts.duplicates
          summary.invalid += counts.invalid
          summary.overLimit += counts.over_limit
        } catch (error) {
          summary.error = error instanceof Error ? error : new Error(String(error))
          break
        }
      }
      // The counts don't say which papers made it: ask the account, and keep in the browser only
      // the papers it doesn't have (invalid ones, those over the limit, those never sent)
      if (!noOtherAccount(owner)) {
        dismissImport()
        return summary
      }
      try {
        const { saved } = await api.saved.ids()
        confirmed.current = new Map(saved.map(({ paper_id, saved_id }) => [paper_id, saved_id]))
        updateAccount((current) => ({ ...current, ids: new Map(confirmed.current), loaded: true, synced: true }))
        const inAccount = new Set(confirmed.current.keys())
        const left = latestLocal.current.filter((paper) => !inAccount.has(paper.id))
        if (left.length !== latestLocal.current.length) commitLocal(left)
        summary.left = left.length
      } catch (error) {
        summary.error ??= error instanceof Error ? error : new Error(String(error))
      }
      dismissImport()
      setVersion((n) => n + 1)
      if (summary.error) handleAuthError(summary.error)
      return summary
    },
    [commitLocal, dismissImport, handleAuthError, noOtherAccount, updateAccount],
  )

  const importLocal = useCallback((): Promise<ImportSummary> => {
    if (!runningImport.current) {
      runningImport.current = runImport().finally(() => {
        runningImport.current = null
        setImporting(null)
      })
    }
    return runningImport.current
  }, [runImport])

  const loadCollections = useCallback(async (): Promise<Collection[]> => {
    const known = latestAccount.current.collections
    if (known) return known
    const owner = latestAccount.current.userId
    const { collections } = await api.collections.list()
    if (stillSignedIn(owner)) updateAccount((current) => ({ ...current, collections }))
    return collections
  }, [stillSignedIn, updateAccount])

  const updateCollections = useCallback(
    (change: Collection[] | null | ((current: Collection[] | null) => Collection[] | null)) =>
      updateAccount((current) => ({
        ...current,
        collections: typeof change === 'function' ? change(current.collections) : change,
      })),
    [updateAccount],
  )

  const value = useMemo<SavedState>(() => {
    // State of another user (just signed out, say) never shows
    const own = account.userId === userId ? account : { ...NO_ACCOUNT, userId }
    const server = mode === 'server'
    return {
      mode,
      ready: me !== null && (!server || own.loaded),
      synced: server && own.synced,
      count: server ? own.ids.size : papers.length,
      localPapers: papers,
      isSaved: (paperId) => (server ? own.ids.has(paperId) : papers.some((p) => p.id === paperId)),
      savedIdOf: (paperId) => (server ? own.ids.get(paperId) || undefined : undefined),
      toggle,
      ensureSaved,
      clear,
      importLocal,
      importing,
      discardLocal,
      importDismissed,
      dismissImport,
      version,
      collections: own.collections,
      loadCollections,
      updateCollections,
    }
  }, [
    account,
    userId,
    mode,
    me,
    papers,
    toggle,
    ensureSaved,
    clear,
    importLocal,
    importing,
    discardLocal,
    importDismissed,
    dismissImport,
    version,
    loadCollections,
    updateCollections,
  ])

  return <SavedContext value={value}>{children}</SavedContext>
}

export function useSaved(): SavedState {
  const state = useContext(SavedContext)
  if (!state) throw new Error('useSaved needs a <SavedProvider> above it')
  return state
}
