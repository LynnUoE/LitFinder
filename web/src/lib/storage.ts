/**
 * Browser storage, wrapped: private windows and blocked site data can throw, quota errors are
 * swallowed (the feature just doesn't persist), and data of the wrong shape reads as the fallback,
 * so a corrupt or hand-edited entry can never crash a page.
 */
import type { Paper, SearchMode } from '../api/types'

export type StorageArea = 'local' | 'session'

/** Key names; the first four are unchanged from the multi-page app, so existing data still loads */
export const STORAGE_KEYS = {
  /** localStorage: Paper[] saved in this browser, newest first */
  saved: 'litfinder_saved',
  /** localStorage: RecentSearch[], newest first, at most 6 */
  recent: 'litfinder_recent',
  /** sessionStorage: {[paperId]: Paper} seen in results, for the detail page's instant render */
  seen: 'litfinder_seen',
  /** sessionStorage: {[history entry key]: scrollY} */
  scroll: 'litfinder_scroll',
  /** sessionStorage: {[history entry key]: the results page's sort, filters and open panels} */
  resultsView: 'litfinder_results_view',
  /** sessionStorage: set once the import banner is dismissed */
  importDismissed: 'litfinder_import_dismissed',
  /** sessionStorage: a paper to save after sign-in */
  pendingSave: 'litfinder_pending_save',
} as const

/** sessionStorage key of a results page's cached response; `search` is location.search */
export const resultCacheKey = (search: string): string => `litfinder_result:${search}`

export interface RecentSearch {
  query: string
  mode: SearchMode
}

function storageArea(area: StorageArea): Storage {
  return area === 'local' ? window.localStorage : window.sessionStorage
}

/** The stored JSON if it passes `guard`, else `fallback` (also when the key is missing or unreadable) */
export function readJson<T>(
  key: string,
  fallback: T,
  guard: (value: unknown) => value is T,
  area: StorageArea = 'local',
): T {
  try {
    const raw = storageArea(area).getItem(key)
    if (!raw) return fallback
    const value: unknown = JSON.parse(raw)
    return guard(value) ? value : fallback
  } catch {
    return fallback
  }
}

/** The stored array's items that pass `isItem`; [] when the value isn't an array */
export function readList<T>(key: string, isItem: (value: unknown) => value is T, area: StorageArea = 'local'): T[] {
  const list = readJson(key, [] as unknown[], Array.isArray, area)
  return list.filter(isItem)
}

/** The stored object's values that pass `isValue`; {} when the value isn't a plain object */
export function readMap<T>(
  key: string,
  isValue: (value: unknown) => value is T,
  area: StorageArea = 'local',
): Record<string, T> {
  const map = readJson<Record<string, unknown>>(key, {}, isRecord, area)
  return Object.fromEntries(Object.entries(map).filter((entry): entry is [string, T] => isValue(entry[1])))
}

/** Store `value` as JSON; false when storage is unavailable or full */
export function writeJson(key: string, value: unknown, area: StorageArea = 'local'): boolean {
  try {
    storageArea(area).setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}

export function removeItem(key: string, area: StorageArea = 'local'): void {
  try {
    storageArea(area).removeItem(key)
  } catch {
    // Storage unavailable: nothing to remove
  }
}

// ---------------------------------------------------------------- shape guards

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const isOptional = (value: unknown, type: 'string' | 'number' | 'boolean'): boolean =>
  value === undefined || value === null || typeof value === type

/** A paper whose fields the pages can render without crashing */
export function isPaper(value: unknown): value is Paper {
  if (!isRecord(value) || typeof value.id !== 'string') return false
  if (!Array.isArray(value.authors) || !value.authors.every((a) => typeof a === 'string')) return false
  return (
    ['title', 'publication_date', 'journal', 'abstract', 'doi', 'url', 'type', 'agent_reason', 'saved_at'].every((k) =>
      isOptional(value[k], 'string'),
    ) &&
    isOptional(value.citations, 'number') &&
    isOptional(value.open_access, 'boolean') &&
    isOptional(value.rank, 'number')
  )
}

export function isRecentSearch(value: unknown): value is RecentSearch {
  return isRecord(value) && typeof value.query === 'string' && (value.mode === 'search' || value.mode === 'agent')
}

// ---------------------------------------------------------------- recent searches and seen papers

const MAX_RECENT = 6

/** Put a search at the front of this browser's recent searches (one entry per query, at most 6) */
export function addRecentSearch(query: string, mode: SearchMode): void {
  const recent = readList(STORAGE_KEYS.recent, isRecentSearch).filter((r) => r.query !== query)
  writeJson(STORAGE_KEYS.recent, [{ query, mode }, ...recent].slice(0, MAX_RECENT))
}

/** Remember papers shown in results, so the detail page can render them before its request returns */
export function rememberSeen(papers: Paper[]): void {
  const seen = readMap(STORAGE_KEYS.seen, isPaper, 'session')
  for (const paper of papers) if (paper.id) seen[paper.id] = paper
  writeJson(STORAGE_KEYS.seen, seen, 'session')
}

/** A paper remembered by rememberSeen, if any */
export function readSeen(paperId: string): Paper | undefined {
  const seen = readMap(STORAGE_KEYS.seen, isPaper, 'session')
  return Object.hasOwn(seen, paperId) ? seen[paperId] : undefined
}
