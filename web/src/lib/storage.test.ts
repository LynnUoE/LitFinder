import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Paper } from '../api/types'
import {
  STORAGE_KEYS,
  isPaper,
  isRecentSearch,
  readJson,
  readList,
  readMap,
  removeItem,
  resultCacheKey,
  writeJson,
} from './storage'

const paper: Paper = {
  id: 'W1',
  title: 'Deep learning',
  authors: ['Yann LeCun'],
  publication_date: '2015-05-27',
  journal: 'Nature',
  abstract: null,
  doi: 'https://doi.org/10.1038/nature14539',
  url: null,
  citations: 100,
  open_access: false,
  type: 'journal-article',
}

const isNumber = (value: unknown): value is number => typeof value === 'number'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('readJson and writeJson', () => {
  it('round-trips JSON in local and session storage', () => {
    expect(writeJson('k', 42)).toBe(true)
    expect(readJson('k', 0, isNumber)).toBe(42)
    expect(writeJson('k', 7, 'session')).toBe(true)
    expect(readJson('k', 0, isNumber, 'session')).toBe(7)
    expect(localStorage.getItem('k')).toBe('42')
  })

  it('returns the fallback for a missing key, corrupt JSON or the wrong shape', () => {
    expect(readJson('missing', -1, isNumber)).toBe(-1)
    localStorage.setItem('k', '{not json')
    expect(readJson('k', -1, isNumber)).toBe(-1)
    localStorage.setItem('k', '"a string"')
    expect(readJson('k', -1, isNumber)).toBe(-1)
  })

  it('returns the fallback when storage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Blocked', 'SecurityError')
    })
    expect(readJson('k', -1, isNumber)).toBe(-1)
  })

  it('reports a failed write instead of throwing', () => {
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Full', 'QuotaExceededError')
    })
    expect(writeJson('k', 1)).toBe(false)
  })

  it('removes a key', () => {
    writeJson('k', 1)
    removeItem('k')
    expect(localStorage.getItem('k')).toBeNull()
  })
})

describe('readList', () => {
  it('reads saved papers in the existing format', () => {
    const saved = [{ ...paper, rank: 3, analysis: null, saved_at: '2026-12-01T10:00:00.000Z' }]
    localStorage.setItem(STORAGE_KEYS.saved, JSON.stringify(saved))
    expect(readList(STORAGE_KEYS.saved, isPaper)).toEqual(saved)
  })

  it('gives [] for corrupt data or a value that is not a list', () => {
    localStorage.setItem(STORAGE_KEYS.saved, '[{"id":')
    expect(readList(STORAGE_KEYS.saved, isPaper)).toEqual([])
    localStorage.setItem(STORAGE_KEYS.saved, JSON.stringify({ id: 'W1' }))
    expect(readList(STORAGE_KEYS.saved, isPaper)).toEqual([])
    localStorage.setItem(STORAGE_KEYS.saved, 'null')
    expect(readList(STORAGE_KEYS.saved, isPaper)).toEqual([])
  })

  it('drops items of the wrong shape and keeps the rest', () => {
    const bad = [
      null,
      'W2',
      { id: 7, authors: [] },
      { ...paper, id: 'W3', authors: 'Someone' },
      { ...paper, id: 'W4', publication_date: 2015 },
      { ...paper, id: 'W5', journal: { name: 'Nature' } },
      { ...paper, id: 'W6', citations: '12' },
    ]
    localStorage.setItem(STORAGE_KEYS.saved, JSON.stringify([paper, ...bad]))
    expect(readList(STORAGE_KEYS.saved, isPaper)).toEqual([paper])
  })

  it('reads recent searches and drops malformed ones', () => {
    localStorage.setItem(
      STORAGE_KEYS.recent,
      JSON.stringify([{ query: 'a', mode: 'agent' }, { query: 'b', mode: 'other' }, { query: 3, mode: 'search' }]),
    )
    expect(readList(STORAGE_KEYS.recent, isRecentSearch)).toEqual([{ query: 'a', mode: 'agent' }])
  })
})

describe('readMap', () => {
  it('reads the seen-papers map and drops bad entries', () => {
    sessionStorage.setItem(STORAGE_KEYS.seen, JSON.stringify({ W1: { ...paper, rank: 1 }, W2: 'oops', W3: null }))
    expect(readMap(STORAGE_KEYS.seen, isPaper, 'session')).toEqual({ W1: { ...paper, rank: 1 } })
  })

  it('gives {} for a list or corrupt data', () => {
    sessionStorage.setItem(STORAGE_KEYS.seen, JSON.stringify([paper]))
    expect(readMap(STORAGE_KEYS.seen, isPaper, 'session')).toEqual({})
    sessionStorage.setItem(STORAGE_KEYS.seen, '{')
    expect(readMap(STORAGE_KEYS.seen, isPaper, 'session')).toEqual({})
  })
})

describe('key names', () => {
  it('keeps the multi-page app keys, so existing data still loads', () => {
    expect(STORAGE_KEYS.saved).toBe('litfinder_saved')
    expect(STORAGE_KEYS.recent).toBe('litfinder_recent')
    expect(STORAGE_KEYS.seen).toBe('litfinder_seen')
    expect(resultCacheKey('?q=foo&mode=agent')).toBe('litfinder_result:?q=foo&mode=agent')
  })
})
