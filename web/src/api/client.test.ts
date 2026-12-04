import { afterEach, describe, expect, it } from 'vitest'
import { analysisResult, publicationResult, searchResult } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { ApiError, api, apiRequest, setCsrfToken, signInUrl } from './client'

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

describe('account and library endpoints', () => {
  it('calls each endpoint with its method and path, and the CSRF token on writes only', async () => {
    const ok = () => json({ status: 'success' })
    const { calls } = mockApi({
      'GET /api/me': ok,
      'POST /api/auth/logout': ok,
      'DELETE /api/me': ok,
      'GET /api/saved': ok,
      'GET /api/saved/ids': ok,
      'GET /api/saved/:id': ok,
      'POST /api/saved': ok,
      'DELETE /api/saved/:id': ok,
      'DELETE /api/saved': ok,
      'POST /api/saved/import': ok,
      'GET /api/collections': ok,
      'POST /api/collections': ok,
      'GET /api/collections/:id': ok,
      'PATCH /api/collections/:id': ok,
      'DELETE /api/collections/:id': ok,
      'PUT /api/collections/:id/papers/:savedId': ok,
      'DELETE /api/collections/:id/papers/:savedId': ok,
      'GET /api/history': ok,
      'DELETE /api/history/:id': ok,
      'DELETE /api/history': ok,
      'GET /api/agent-runs/:id': ok,
    })
    setCsrfToken('token-1')
    const paper = searchResult.results[0]
    await api.me()
    await api.logout()
    await api.deleteAccount()
    await api.saved.list()
    await api.saved.ids()
    await api.saved.get(3)
    await api.saved.save(paper)
    await api.saved.remove(3)
    await api.saved.clear()
    await api.saved.importPapers([paper])
    await api.collections.list()
    await api.collections.create('Chapter 2')
    await api.collections.get(5)
    await api.collections.rename(5, 'Chapter 3')
    await api.collections.remove(5)
    await api.collections.addPaper(5, 3)
    await api.collections.removePaper(5, 3)
    await api.history.list()
    await api.history.list({ limit: 30, before: 120 })
    await api.history.remove(8)
    await api.history.clear()
    await api.agentRun(9)

    expect(calls.map((c) => `${c.method} ${c.path}${c.query.size ? `?${c.query}` : ''}`)).toEqual([
      'GET /api/me',
      'POST /api/auth/logout',
      'DELETE /api/me',
      'GET /api/saved',
      'GET /api/saved/ids',
      'GET /api/saved/3',
      'POST /api/saved',
      'DELETE /api/saved/3',
      'DELETE /api/saved',
      'POST /api/saved/import',
      'GET /api/collections',
      'POST /api/collections',
      'GET /api/collections/5',
      'PATCH /api/collections/5',
      'DELETE /api/collections/5',
      'PUT /api/collections/5/papers/3',
      'DELETE /api/collections/5/papers/3',
      'GET /api/history',
      'GET /api/history?limit=30&before=120',
      'DELETE /api/history/8',
      'DELETE /api/history',
      'GET /api/agent-runs/9',
    ])
    for (const call of calls) {
      expect(call.credentials).toBe('same-origin')
      expect(call.headers.get('X-CSRF-Token')).toBe(call.method === 'GET' ? null : 'token-1')
    }
    expect(calls[6].body).toEqual({ paper })
    expect(calls[9].body).toEqual({ papers: [paper] })
    expect(calls[11].body).toEqual({ name: 'Chapter 2' })
    expect(calls[13].body).toEqual({ name: 'Chapter 3' })
    // No body on the other writes, so no Content-Type
    expect(calls[7].headers.get('Content-Type')).toBeNull()
    expect(calls[15].headers.get('Content-Type')).toBeNull()
  })

  it('passes the error code of a library error', async () => {
    mockApi({
      'GET /api/saved': () => json({ status: 'error', message: 'Sign in to continue.', code: 'unauthenticated' }, 401),
      'POST /api/collections': () =>
        json({ status: 'error', message: 'You already have a collection called "Thesis".', code: 'conflict' }, 409),
    })
    expect(await apiErrorOf(api.saved.list())).toMatchObject({ status: 401, code: 'unauthenticated' })
    expect(await apiErrorOf(api.collections.create('Thesis'))).toMatchObject({
      status: 409,
      code: 'conflict',
      message: 'You already have a collection called "Thesis".',
    })
  })

  it('builds sign-in links that come back to a path on this site', () => {
    expect(signInUrl('github', '/results?q=graph neural networks&mode=agent')).toBe(
      '/api/auth/github/login?next=%2Fresults%3Fq%3Dgraph%20neural%20networks%26mode%3Dagent',
    )
    expect(signInUrl('google', '/')).toBe('/api/auth/google/login?next=%2F')
  })
})
