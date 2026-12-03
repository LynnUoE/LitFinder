/**
 * Data kept per browser history entry, so Back and Forward bring an entry back as the reader left
 * it: its scroll offset, and the results page's sort, filters and open panels. Each store is a
 * sessionStorage map {[entry key]: value} holding the newest 50 entries; like the browser's own
 * restoration it lasts for the tab, across reloads.
 */
import { readMap, writeJson } from './storage'

const MAX_ENTRIES = 50

/** Where the first entry's own key is kept in its history state */
const STATE_FIELD = 'litfinderEntryKey'

/** Used when the history state can't be written */
const DOCUMENT_KEY = `first-${Math.random().toString(36).slice(2, 10)}`

/**
 * The key an entry's data is stored under: its router key, except for the first entry of a page
 * load. That one is always "default", whatever the page, so it gets a random key of its own, kept in
 * the entry's history state: reloading the entry, or coming Back to it, finds its data, and a new
 * page load never inherits another page's.
 */
export function historyEntryKey(routerKey: string): string {
  if (routerKey !== 'default') return routerKey
  try {
    const state: unknown = window.history.state
    const current = typeof state === 'object' && state !== null ? (state as Record<string, unknown>) : {}
    const own = current[STATE_FIELD]
    if (typeof own === 'string' && own) return own
    const key = `first-${Math.random().toString(36).slice(2, 10)}`
    window.history.replaceState({ ...current, [STATE_FIELD]: key }, '')
    return key
  } catch {
    return DOCUMENT_KEY
  }
}

/** Store `value` for the entry `key` in the map `store`, dropping the oldest entries past 50 */
export function saveEntryValue<T>(store: string, key: string, value: T, isValue: (value: unknown) => value is T): void {
  const entries = readMap(store, isValue, 'session')
  // Re-inserting moves the key to the end, so the oldest entries come first when trimming
  delete entries[key]
  entries[key] = value
  const keys = Object.keys(entries)
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) delete entries[old]
  writeJson(store, entries, 'session')
}

/** The value stored for the entry `key` in the map `store`, or undefined */
export function readEntryValue<T>(store: string, key: string, isValue: (value: unknown) => value is T): T | undefined {
  const entries = readMap(store, isValue, 'session')
  return Object.hasOwn(entries, key) ? entries[key] : undefined
}
