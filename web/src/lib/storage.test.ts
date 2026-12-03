import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Paper } from '../api/types'
import {
  MAX_CACHED_RESULTS,
  STORAGE_KEYS,
  addRecentSearch,
  cacheResult,
  isPaper,
  isRecentSearch,
  readJson,
  readList,
  readMap,
  readSeen,
  rememberSeen,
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

describe('recent searches and seen papers', () => {
  it('keeps one recent entry per query, newest first, at most 6', () => {
    for (const query of ['a', 'b', 'c', 'd', 'e', 'f', 'g']) addRecentSearch(query, 'search')
    addRecentSearch('d', 'agent')
    expect(readList(STORAGE_KEYS.recent, isRecentSearch)).toEqual([
      { query: 'd', mode: 'agent' },
      { query: 'g', mode: 'search' },
      { query: 'f', mode: 'search' },
      { query: 'e', mode: 'search' },
      { query: 'c', mode: 'search' },
      { query: 'b', mode: 'search' },
    ])
  })

  it('remembers seen papers by id across searches, skipping papers without one', () => {
    rememberSeen([{ ...paper, rank: 1 }, { ...paper, id: '', title: 'No id' }])
    rememberSeen([{ ...paper, id: 'W2', rank: 2 }])
    expect(readSeen('W1')).toEqual({ ...paper, rank: 1 })
    expect(readSeen('W2')?.rank).toBe(2)
    expect(readSeen('')).toBeUndefined()
    expect(readSeen('W3')).toBeUndefined()
    expect(Object.keys(JSON.parse(sessionStorage.getItem(STORAGE_KEYS.seen) ?? '{}'))).toEqual(['W1', 'W2'])
  })
})

describe('cached results', () => {
  const cached = () =>
    Object.keys(sessionStorage)
      .filter((key) => key.startsWith('litfinder_result:'))
      .sort()

  it('keeps the newest 20, dropping the oldest', () => {
    // One cached before the list of cached results was kept counts as the oldest
    sessionStorage.setItem(resultCacheKey('?q=older'), '{"results": []}')
    for (let i = 1; i <= MAX_CACHED_RESULTS + 2; i += 1) {
      expect(cacheResult(resultCacheKey(`?q=${String(i).padStart(2, '0')}`), { results: [], n: i })).toBe(true)
    }
    expect(cached()).toEqual(
      Array.from({ length: MAX_CACHED_RESULTS }, (_, i) => resultCacheKey(`?q=${String(i + 3).padStart(2, '0')}`)),
    )
    // Caching one again makes it the newest
    cacheResult(resultCacheKey('?q=03'), { results: [], n: 3 })
    cacheResult(resultCacheKey('?q=new'), { results: [] })
    expect(cached()).not.toContain(resultCacheKey('?q=04'))
    expect(cached()).toContain(resultCacheKey('?q=03'))
    expect(JSON.parse(sessionStorage.getItem(resultCacheKey('?q=22')) ?? 'null')).toEqual({ results: [], n: 22 })
  })

  it('makes room when storage is full, oldest first', () => {
    for (const q of ['a', 'b', 'c']) cacheResult(resultCacheKey(`?q=${q}`), { results: [] })
    // Room for the new answer only once two older ones are gone
    const setItem = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === resultCacheKey('?q=big') && cached().length > 1) throw new DOMException('Full', 'QuotaExceededError')
      setItem.call(this, key, value)
    })
    expect(cacheResult(resultCacheKey('?q=big'), { results: [] })).toBe(true)
    expect(cached()).toEqual([resultCacheKey('?q=big'), resultCacheKey('?q=c')].sort())
  })

  it("says so when an answer can't be stored even then", () => {
    cacheResult(resultCacheKey('?q=a'), { results: [] })
    const setItem = Storage.prototype.setItem
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
      if (key === resultCacheKey('?q=huge')) throw new DOMException('Full', 'QuotaExceededError')
      setItem.call(this, key, value)
    })
    expect(cacheResult(resultCacheKey('?q=huge'), { results: [] })).toBe(false)
    expect(cached()).toEqual([])
  })

  it('remembers the newest 200 seen papers', () => {
    rememberSeen(Array.from({ length: 150 }, (_, i) => ({ ...paper, id: `W${i}` })))
    rememberSeen([{ ...paper, id: 'W0', title: 'Seen again' }])
    rememberSeen(Array.from({ length: 100 }, (_, i) => ({ ...paper, id: `X${i}` })))
    const seen = Object.keys(JSON.parse(sessionStorage.getItem(STORAGE_KEYS.seen) ?? '{}'))
    expect(seen).toHaveLength(200)
    expect(readSeen('W0')?.title).toBe('Seen again') // Seen again recently, so kept
    expect(readSeen('W1')).toBeUndefined()
    expect(readSeen('W51')?.id).toBe('W51')
    expect(readSeen('X99')?.id).toBe('X99')
  })
})
