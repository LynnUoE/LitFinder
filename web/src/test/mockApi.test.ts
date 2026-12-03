import { describe, expect, it } from 'vitest'
import { frame, json, mockApi, sse } from './mockApi'

async function chunksOf(response: Response): Promise<Uint8Array[]> {
  const reader = response.body!.getReader()
  const chunks: Uint8Array[] = []
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return chunks
    chunks.push(value)
  }
}

const decode = (chunks: Uint8Array[]) => new TextDecoder().decode(new Uint8Array(chunks.flatMap((c) => [...c])))

describe('mockApi', () => {
  it('matches :param routes and records the calls', async () => {
    const { calls } = mockApi({ 'GET /api/publication/:id': (req) => json({ id: req.params.id }) })
    const response = await fetch('/api/publication/W1?x=2')
    await expect(response.json()).resolves.toEqual({ id: 'W1' })
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/api/publication/W1' })
    expect(calls[0].query.get('x')).toBe('2')
  })

  it('rejects a request no route matches', async () => {
    mockApi({})
    await expect(fetch('/api/nope')).rejects.toThrow('mockApi: no route for GET /api/nope')
  })

  it('rejects a pending request when it is aborted', async () => {
    mockApi({ 'GET /api/slow': () => new Promise<Response>(() => {}) })
    const controller = new AbortController()
    const request = fetch('/api/slow', { signal: controller.signal })
    controller.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('errors the body of a response when the request is aborted after it arrives', async () => {
    mockApi({
      'GET /api/stream': () => sse([frame('a', 1), frame('b', 2), frame('c', 3)]),
      'GET /api/json': () => json({ status: 'success' }),
    })
    const streamed = new AbortController()
    const reader = (await fetch('/api/stream', { signal: streamed.signal })).body!.getReader()
    expect((await reader.read()).done).toBe(false)
    streamed.abort()
    await expect(reader.read()).rejects.toMatchObject({ name: 'AbortError' })

    const parsed = new AbortController()
    const response = await fetch('/api/json', { signal: parsed.signal })
    parsed.abort()
    await expect(response.json()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('leaves a body alone when the request is not aborted', async () => {
    mockApi({ 'GET /api/json': () => json({ status: 'success' }, 201, { 'X-Test': '1' }) })
    const response = await fetch('/api/json', { signal: new AbortController().signal })
    expect(response.status).toBe(201)
    expect(response.headers.get('X-Test')).toBe('1')
    await expect(response.json()).resolves.toEqual({ status: 'success' })
  })
})

describe('sse', () => {
  const frames = [frame('step_started', { step: 1, final: false }), frame('result', { status: 'success', summary: 'Ünïcode ✓' })]

  it('streams each frame as a chunk', async () => {
    const response = sse(frames)
    expect(response.headers.get('Content-Type')).toBe('text/event-stream')
    const chunks = await chunksOf(response)
    expect(chunks).toHaveLength(2)
    expect(decode(chunks)).toBe(frames.join(''))
  })

  it('splits frames in the middle of a line', async () => {
    const chunks = await chunksOf(sse(frames, { splitMidLine: true }))
    expect(chunks).toHaveLength(4)
    expect(new TextDecoder().decode(chunks[0])).toBe('event: st')
    expect(decode(chunks)).toBe(frames.join(''))
  })

  it('splits the bytes inside a multi-byte character', async () => {
    const text = frames.join('')
    const offset = new TextEncoder().encode(text.slice(0, text.indexOf('Ü'))).length + 1
    const chunks = await chunksOf(sse(frames, { splitBytes: offset }))
    expect(chunks).toHaveLength(2)
    expect(new TextDecoder().decode(chunks[0])).toMatch(/�$/)
    expect(decode(chunks)).toBe(text)
  })
})
