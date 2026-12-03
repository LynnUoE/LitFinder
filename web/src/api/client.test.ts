import { afterEach, describe, expect, it } from 'vitest'
import { agentResult, analysisResult, publicationResult, searchResult } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { ApiError, api, apiRequest, setCsrfToken } from './client'

afterEach(() => {
  setCsrfToken(null)
})

async function apiErrorOf(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ApiError)
  return error as ApiError
}

describe('apiRequest', () => {
  it('returns the JSON body of a success', async () => {
    mockApi({ 'GET /api/thing': () => json({ status: 'success', value: 1 }) })
    await expect(apiRequest('/thing')).resolves.toEqual({ status: 'success', value: 1 })
  })

  it("throws the server's message, status and code", async () => {
    mockApi({ 'POST /api/thing': () => json({ status: 'error', message: 'Missing query parameter', code: 'validation' }, 400) })
    const error = await apiErrorOf(apiRequest('/thing', { method: 'POST', body: {} }))
    expect(error.message).toBe('Missing query parameter')
    expect(error.status).toBe(400)
    expect(error.code).toBe('validation')
    expect(error.retryAfter).toBeUndefined()
  })

  it('treats a 200 with status "error" as a failure', async () => {
    mockApi({ 'GET /api/thing': () => json({ status: 'error', message: 'No publication found' }) })
    const error = await apiErrorOf(apiRequest('/thing'))
    expect(error.message).toBe('No publication found')
    expect(error.status).toBe(200)
  })

  it('falls back to a message with the HTTP status', async () => {
    mockApi({
      'GET /api/html': () => new Response('<h1>Bad Gateway</h1>', { status: 502, headers: { 'Content-Type': 'text/html' } }),
      'GET /api/empty': () => json({ status: 'error', message: '' }, 500),
    })
    expect((await apiErrorOf(apiRequest('/html'))).message).toBe('The server returned an error (HTTP 502).')
    expect((await apiErrorOf(apiRequest('/empty'))).message).toBe('The server returned an error (HTTP 500).')
  })

  it('rejects a 2xx response that is not JSON', async () => {
    mockApi({ 'GET /api/page': () => new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } }) })
    const error = await apiErrorOf(apiRequest('/page'))
    expect(error.message).toBe('The server returned an unexpected response.')
    expect(error.status).toBe(200)
  })

  it('reads retryAfter from the body first', async () => {
    mockApi({
      'POST /api/search': () =>
        json({ status: 'error', message: 'Limit', code: 'rate_limited', retry_after: 120 }, 429, { 'Retry-After': '999' }),
    })
    const error = await apiErrorOf(apiRequest('/search', { method: 'POST', body: {} }))
    expect(error.status).toBe(429)
    expect(error.code).toBe('rate_limited')
    expect(error.retryAfter).toBe(120)
  })

  it('reads retryAfter from the Retry-After header when the body has none', async () => {
    mockApi({
      'POST /api/agent-search': () => json({ status: 'error', message: 'Busy', code: 'busy' }, 503, { 'Retry-After': '30' }),
      'POST /api/search': () => new Response('Too many', { status: 429, headers: { 'Retry-After': 'soon' } }),
    })
    const busy = await apiErrorOf(apiRequest('/agent-search', { method: 'POST', body: {} }))
    expect(busy.retryAfter).toBe(30)
    expect(busy.code).toBe('busy')
    const limited = await apiErrorOf(apiRequest('/search', { method: 'POST', body: {} }))
    expect(limited.retryAfter).toBeUndefined()
    expect(limited.code).toBeUndefined()
  })

  it('sends JSON with Content-Type only when there is a body', async () => {
    const { calls } = mockApi({
      'GET /api/thing': () => json({ status: 'success' }),
      'POST /api/thing': () => json({ status: 'success' }),
    })
    await apiRequest('/thing')
    await apiRequest('/thing', { method: 'POST', body: { query: 'x' } })
    expect(calls[0].headers.get('Content-Type')).toBeNull()
    expect(calls[0].headers.get('Accept')).toBe('application/json')
    expect(calls[0].credentials).toBe('same-origin')
    expect(calls[1].headers.get('Content-Type')).toBe('application/json')
    expect(calls[1].body).toEqual({ query: 'x' })
  })

  it('sends the CSRF token only on writes, and only once it is set', async () => {
    const { calls } = mockApi({
      'GET /api/thing': () => json({ status: 'success' }),
      'POST /api/thing': () => json({ status: 'success' }),
      'DELETE /api/thing': () => json({ status: 'success' }),
    })
    await apiRequest('/thing', { method: 'POST' })
    setCsrfToken('token-1')
    await apiRequest('/thing')
    await apiRequest('/thing', { method: 'POST', body: {} })
    await apiRequest('/thing', { method: 'DELETE' })
    expect(calls.map((call) => call.headers.get('X-CSRF-Token'))).toEqual([null, null, 'token-1', 'token-1'])
    expect(calls[3].headers.get('Content-Type')).toBeNull()
  })

  it('lets an abort reject with the AbortError, not an ApiError', async () => {
    mockApi({ 'GET /api/slow': () => new Promise<Response>(() => {}) })
    const controller = new AbortController()
    const request = apiRequest('/slow', { signal: controller.signal })
    controller.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('lets an abort during the body download reject with the AbortError too', async () => {
    const { fetch } = mockApi({
      'GET /api/slow-body': () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(stream) {
              stream.enqueue(new TextEncoder().encode('{"status": "succ'))
            },
            pull: () => new Promise<void>(() => {}), // the rest never arrives
          }),
          { headers: { 'Content-Type': 'application/json' } },
        ),
    })
    const controller = new AbortController()
    const request = apiRequest('/slow-body', { signal: controller.signal })
    await fetch.mock.results[0].value // the headers have arrived; the body is downloading
    controller.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('api endpoints', () => {
  it('posts a pipeline search with its options', async () => {
    const { calls } = mockApi({ 'POST /api/search': () => json(searchResult) })
    const result = await api.search('speculative decoding', { max_results: 20, from_year: 2020 })
    expect(result.results).toHaveLength(3)
    expect(calls[0].body).toEqual({ query: 'speculative decoding', options: { max_results: 20, from_year: 2020 } })
  })

  it('posts an agent search with empty options', async () => {
    const { calls } = mockApi({ 'POST /api/agent-search': () => json(agentResult) })
    const result = await api.agentSearch('who works on speculative decoding?')
    expect(result.agent.trace).toHaveLength(4)
    expect(calls[0].body).toEqual({ query: 'who works on speculative decoding?', options: {} })
  })

  it('encodes a DOI id into one path segment', async () => {
    const { calls } = mockApi({
      'GET /api/publication/:id': () => json(publicationResult),
      'GET /api/publication/:id/analyze': () => json(analysisResult),
    })
    await api.publication('https://doi.org/10.1038/nature14539')
    await api.analyze('W2963403868')
    expect(calls[0].path).toBe('/api/publication/https%3A%2F%2Fdoi.org%2F10.1038%2Fnature14539')
    expect(calls[0].params.id).toBe('https://doi.org/10.1038/nature14539')
    expect(calls[1].path).toBe('/api/publication/W2963403868/analyze')
  })

  it('reports an unhealthy server as a 503 ApiError', async () => {
    mockApi({
      'GET /api/health_check': () =>
        json({ status: 'unhealthy', checks: { llm: { status: 'invalid_key', checked_at: 'x', message: 'Rejected' } } }, 503),
    })
    const error = await apiErrorOf(api.health())
    expect(error.status).toBe(503)
  })
})
