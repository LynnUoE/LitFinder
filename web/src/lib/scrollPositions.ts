/**
 * Where each history entry was scrolled to, so Back can return the reader to the same place.
 * Kept in sessionStorage under `litfinder_scroll` as {[entry key]: scrollY}, the newest 50 entries
 * (see historyEntries.ts for the entry keys).
 */
import { readEntryValue, saveEntryValue } from './historyEntries'
import { STORAGE_KEYS } from './storage'

const isOffset = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0

/** Remember that the entry `key` is scrolled to `y` */
export function saveScrollPosition(key: string, y: number): void {
  if (isOffset(y)) saveEntryValue(STORAGE_KEYS.scroll, key, Math.round(y), isOffset)
}

/** The saved offset of the entry `key`, or undefined if it was never scrolled */
export function readScrollPosition(key: string): number | undefined {
  return readEntryValue(STORAGE_KEYS.scroll, key, isOffset)
}
