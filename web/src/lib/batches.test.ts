import { describe, expect, it } from 'vitest'
import { IMPORT_LIMITS, chunkForImport } from './batches'

const bodyBytes = (batch: unknown[]) => new TextEncoder().encode(JSON.stringify({ papers: batch })).length

describe('chunkForImport', () => {
  it('cuts 230 small papers into batches of 100, 100 and 30, in order', () => {
    const papers = Array.from({ length: 230 }, (_, i) => ({ id: `W${i}`, title: `Paper ${i}` }))
    const batches = chunkForImport(papers)
    expect(batches.map((batch) => batch.length)).toEqual([100, 100, 30])
    expect(batches.flat()).toEqual(papers)
  })

  it('splits by bytes when abstracts are long, keeping each body within the limit', () => {
    // About 20 KB each, as the longest abstracts the server keeps: about 50 fit in 1 MB
    const papers = Array.from({ length: 120 }, (_, i) => ({ id: `W${i}`, abstract: 'é'.repeat(10_000) }))
    const batches = chunkForImport(papers)
    expect(batches.length).toBeGreaterThan(2)
    for (const batch of batches) {
      expect(batch.length).toBeLessThanOrEqual(IMPORT_LIMITS.maxItems)
      expect(bodyBytes(batch)).toBeLessThanOrEqual(IMPORT_LIMITS.maxBytes)
    }
    expect(batches.flat()).toEqual(papers)
    // Counted in UTF-8 bytes, not characters: 'é' is two bytes, so 20 KB per paper
    expect(batches[0].length).toBe(Math.floor(IMPORT_LIMITS.maxBytes / (bodyBytes([papers[0]]) - 12)))
  })

  it('measures the exact body: a batch can fill the limit to the byte', () => {
    const item = { id: 'W1' } // {"id":"W1"} is 11 bytes
    const limits = { maxItems: 100, maxBytes: bodyBytes([item, item, item]) }
    expect(chunkForImport([item, item, item, item], limits).map((b) => b.length)).toEqual([3, 1])
  })

  it('sends a paper too large for any batch on its own', () => {
    const big = { id: 'W2', abstract: 'x'.repeat(2000) }
    const batches = chunkForImport([{ id: 'W1' }, big, { id: 'W3' }], { maxItems: 100, maxBytes: 500 })
    expect(batches).toEqual([[{ id: 'W1' }], [big], [{ id: 'W3' }]])
  })

  it('returns no batches for no papers', () => {
    expect(chunkForImport([])).toEqual([])
  })
})
