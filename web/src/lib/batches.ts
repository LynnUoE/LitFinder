/**
 * Splitting the papers saved in the browser into POST /api/saved/import requests: the server takes
 * at most 100 papers per request and a 2 MB body, so each batch stays within 100 items and about
 * 1 MB of JSON.
 */

export interface BatchLimits {
  maxItems: number
  /** Of the request body, {"papers":[...]}, as UTF-8 */
  maxBytes: number
}

export const IMPORT_LIMITS: BatchLimits = { maxItems: 100, maxBytes: 1_000_000 }

/** `{"papers":[` and `]}` around the items */
const ENVELOPE_BYTES = '{"papers":[]}'.length

/**
 * `items` in order, cut into batches of at most `maxItems` items whose JSON body is at most
 * `maxBytes`. An item too large for any batch goes alone in one (the server then refuses it).
 */
export function chunkForImport<T>(items: T[], limits: BatchLimits = IMPORT_LIMITS): T[][] {
  const encoder = new TextEncoder()
  const batches: T[][] = []
  let batch: T[] = []
  let bytes = ENVELOPE_BYTES
  for (const item of items) {
    const size = encoder.encode(JSON.stringify(item)).length
    // A comma between items
    const added = batch.length ? size + 1 : size
    if (batch.length && (batch.length >= limits.maxItems || bytes + added > limits.maxBytes)) {
      batches.push(batch)
      batch = []
      bytes = ENVELOPE_BYTES
    }
    bytes += batch.length ? size + 1 : size
    batch.push(item)
  }
  if (batch.length) batches.push(batch)
  return batches
}
