/**
 * Saved papers. In `local` mode (the only mode until accounts exist) they live in this browser's
 * localStorage under `litfinder_saved`, newest first, in the format the multi-page app used, and
 * other tabs pick up changes through the `storage` event.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { Paper } from '../api/types'
import { STORAGE_KEYS, isPaper, readList, writeJson } from '../lib/storage'

/** local: kept in this browser; server and signed-out arrive with accounts */
export type SavedMode = 'local' | 'server' | 'signed-out'

export type ToggleOutcome = 'saved' | 'removed' | 'needs-sign-in'

export interface SavedState {
  mode: SavedMode
  /** How many papers are saved (the header badge) */
  count: number
  /** Papers saved in this browser, newest first */
  localPapers: Paper[]
  isSaved(paperId: string): boolean
  /** Save the paper, or remove it if it is already saved */
  toggle(paper: Paper): Promise<ToggleOutcome>
  /** Remove every saved paper */
  clear(): Promise<void>
}

const SavedContext = createContext<SavedState | null>(null)

const readLocal = (): Paper[] => readList(STORAGE_KEYS.saved, isPaper)

/** What a saved paper keeps: everything but the search-specific fields, plus when it was saved */
function snapshot(paper: Paper): Paper {
  const kept: Paper = { ...paper, saved_at: new Date().toISOString() }
  delete kept.agent_reason
  delete kept.relevance_score
  delete kept.topic_matches
  return kept
}

export function SavedProvider({ children }: { children: ReactNode }) {
  const [papers, setPapers] = useState<Paper[]>(readLocal)
  // The list as of the last change, so two quick toggles never work from a stale render
  const latest = useRef(papers)

  const commit = useCallback((next: Paper[]) => {
    latest.current = next
    setPapers(next)
    // A failed write (storage blocked or full) still updates this page; it just won't persist
    writeJson(STORAGE_KEYS.saved, next)
  }, [])

  useEffect(() => {
    // Another tab saved or removed a paper (a null key means that tab cleared its storage)
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== STORAGE_KEYS.saved) return
      const next = readLocal()
      latest.current = next
      setPapers(next)
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [])

  const toggle = useCallback(
    async (paper: Paper): Promise<ToggleOutcome> => {
      const current = latest.current
      if (current.some((p) => p.id === paper.id)) {
        commit(current.filter((p) => p.id !== paper.id))
        return 'removed'
      }
      commit([snapshot(paper), ...current])
      return 'saved'
    },
    [commit],
  )

  const clear = useCallback(async () => commit([]), [commit])

  const value = useMemo<SavedState>(
    () => ({
      mode: 'local',
      count: papers.length,
      localPapers: papers,
      isSaved: (paperId) => papers.some((p) => p.id === paperId),
      toggle,
      clear,
    }),
    [papers, toggle, clear],
  )

  return <SavedContext value={value}>{children}</SavedContext>
}

export function useSaved(): SavedState {
  const state = useContext(SavedContext)
  if (!state) throw new Error('useSaved needs a <SavedProvider> above it')
  return state
}
