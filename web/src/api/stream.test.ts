import { describe, expect, it, vi } from 'vitest'
import { agentResult } from '../test/fixtures'
import { frame, json, liveSse, mockApi, sse } from '../test/mockApi'
import { ApiError } from './client'
import { CONNECTION_LOST, readSse, streamAgentSearch, type SseMessage } from './stream'
import type { AgentEvent } from './types'

const encoder = new TextEncoder()

/** A body that delivers exactly these chunks */
function chunked(...chunks: (string | Uint8Array)[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
      controller.close()
    },
  })
}

async function messagesOf(body: ReadableStream<Uint8Array> | null): Promise<SseMessage[]> {
  const messages: SseMessage[] = []
  for await (const message of readSse(body!)) messages.push(message)
  return messages
}

async function apiErrorOf(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => null,
    (e: unknown) => e,
  )
  expect(error).toBeInstanceOf(ApiError)
  return error as ApiError
}

const STREAM = 'POST /api/agent-search/stream'
const started = frame('run_started', { model: 'gpt-4o', max_steps: 6 })
const step1 = frame('step_started', { step: 1, final: false })
const result = frame('result', { ...agentResult, run_id: null })

describe('readSse', () => {
  it('reads each named event and its data', async () => {
    const messages = await messagesOf(sse([started, step1]).body)
    expect(messages).toEqual([
      { event: 'run_started', data: '{"model":"gpt-4o","max_steps":6}' },
      { event: 'step_started', data: '{"step":1,"final":false}' },
    ])
  })

  it('reads frames split in the middle of a line', async () => {
    const messages = await messagesOf(sse([started, step1, result], { splitMidLine: true }).body)
    expect(messages.map((m) => m.event)).toEqual(['run_started', 'step_started', 'result'])
    expect(JSON.parse(messages[2].data)).toEqual({ ...agentResult, run_id: null })
  })

  it('keeps a character whose bytes arrive in two chunks', async () => {
    const text = frame('result', { summary: '✓ Ünïcode 图 🙂' })
    const bytes = encoder.encode(text)
    // Cut inside the three bytes of ✓, then inside the four of 🙂
    const check = encoder.encode(text.slice(0, text.indexOf('✓'))).length + 1
    const emoji = encoder.encode(text.slice(0, text.indexOf('🙂'))).length + 2
    const messages = await messagesOf(chunked(bytes.slice(0, check), bytes.slice(check, emoji), bytes.slice(emoji)))
    expect(messages).toHaveLength(1)
    expect(JSON.parse(messages[0].data)).toEqual({ summary: '✓ Ünïcode 图 🙂' })

    // The same through the test helper's byte split
    const split = await messagesOf(sse([text], { splitBytes: check }).body)
    expect(JSON.parse(split[0].data).summary).toBe('✓ Ünïcode 图 🙂')
  })

  it('accepts CRLF line endings, also with CR and LF in different chunks', async () => {
    const messages = await messagesOf(chunked('event: a\r\ndata: 1\r', '\n\r\n', 'data: 2\r\n\r\n'))
    expect(messages).toEqual([
      { event: 'a', data: '1' },
      { event: 'message', data: '2' },
    ])
  })

  it('skips comments, pings and frames without data', async () => {
    const messages = await messagesOf(
      chunked(': stream opened\n\n', ': ping\n\n', 'event: nothing\n\n', ':comment\ndata: kept\n\n', 'id: 7\nretry: 10\n\n'),
    )
    expect(messages).toEqual([{ event: 'message', data: 'kept' }])
  })

  it('joins the lines of multi-line data with newlines', async () => {
    const messages = await messagesOf(chunked('event: note\ndata: first\ndata:second\ndata\n\n'))
    expect(messages).toEqual([{ event: 'note', data: 'first\nsecond\n' }])
  })

  it('reads the same events wherever the body is cut, in LF and CRLF', async () => {
    const lf = ': ping\n\nevent: a\ndata: ✓ x\ndata: 🙂\n\ndata: 2\n\n'
    const expected = [
      { event: 'a', data: '✓ x\n🙂' },
      { event: 'message', data: '2' },
    ]
    for (const body of [lf, lf.replaceAll('\n', '\r\n')]) {
      const bytes = encoder.encode(body)
      // Every pair of cuts, so three chunks (some empty), falling anywhere: inside a character,
      // between CR and LF, or between the two line ends of a blank line
      for (let first = 0; first <= bytes.length; first++) {
        for (let second = first; second <= bytes.length; second++) {
          const messages = await messagesOf(
            chunked(bytes.slice(0, first), bytes.slice(first, second), bytes.slice(second)),
          )
          expect(messages, `cut at ${first} and ${second}`).toEqual(expected)
        }
      }
    }
  })

  it('drops a frame the stream cut off before its blank line', async () => {
    const messages = await messagesOf(chunked('data: whole\n\n', 'event: result\ndata: {"half'))
    expect(messages).toEqual([{ event: 'message', data: 'whole' }])
  })

  it('cancels the body and rejects when aborted', async () => {
    const stream = liveSse()
    const controller = new AbortController()
    const messages = readSse(stream.response.body!, controller.signal)
    stream.send(started)
    await expect(messages.next()).resolves.toMatchObject({ value: { event: 'run_started' } })
    const next = messages.next()
    controller.abort()
    await expect(next).rejects.toMatchObject({ name: 'AbortError' })
    expect(stream.cancelled).toBe(true)
  })
})

describe('streamAgentSearch', () => {
  it('posts the query, passes every event on in order and resolves with the answer', async () => {
    const { calls } = mockApi({
      [STREAM]: () =>
        sse([
          ': stream opened\n\n',
          started,
          step1,
          frame('llm_finished', { step: 1, tool_calls: 0, usage: { prompt_tokens: 10, completion_tokens: 2, llm_calls: 1 } }),
          ': ping\n\n',
          result,
        ]),
    })
    const events: AgentEvent[] = []
    const answer = await streamAgentSearch('speculative decoding', { onEvent: (event) => events.push(event) })

    expect(answer).toEqual({ ...agentResult, run_id: null })
    expect(events.map((e) => e.event)).toEqual(['run_started', 'step_started', 'llm_finished', 'result'])
    expect(events[1]).toEqual({ event: 'step_started', data: { step: 1, final: false } })
    expect(calls).toHaveLength(1)
    expect(calls[0].body).toEqual({ query: 'speculative decoding', options: {} })
    expect(calls[0].headers.get('Accept')).toBe('text/event-stream')
    expect(calls[0].headers.get('Content-Type')).toBe('application/json')
    expect(calls[0].credentials).toBe('same-origin')
  })

  it('turns a JSON 429 into an ApiError with its code and retry delay', async () => {
    mockApi({
      [STREAM]: () =>
        json({ status: 'error', message: 'Demo limit', code: 'rate_limited', retry_after: 65 }, 429, { 'Retry-After': '65' }),
    })
    const error = await apiErrorOf(streamAgentSearch('x'))
    expect(error).toMatchObject({ message: 'Demo limit', status: 429, code: 'rate_limited', retryAfter: 65 })
  })

  it('turns a 503 busy into an ApiError, reading the delay from Retry-After', async () => {
    mockApi({ [STREAM]: () => json({ status: 'error', message: 'Busy', code: 'busy' }, 503, { 'Retry-After': '30' }) })
    const error = await apiErrorOf(streamAgentSearch('x'))
    expect(error).toMatchObject({ status: 503, code: 'busy', retryAfter: 30 })
  })

  it('rejects a response that is not an event stream', async () => {
    mockApi({ [STREAM]: () => json({ status: 'success' }) })
    expect((await apiErrorOf(streamAgentSearch('x'))).message).toBe('The server returned an unexpected response.')
  })

  it('falls back to the HTTP status for an error page', async () => {
    mockApi({
      [STREAM]: () => new Response('<h1>Bad Gateway</h1>', { status: 502, headers: { 'Content-Type': 'text/html' } }),
    })
    const error = await apiErrorOf(streamAgentSearch('x'))
    expect(error).toMatchObject({ message: 'The server returned an error (HTTP 502).', status: 502 })
  })

  it("rejects with the agent's message when the run failed", async () => {
    const failed = { status: 'error', message: 'The LLM provider returned an error', results: [], agent: agentResult.agent }
    mockApi({ [STREAM]: () => sse([started, step1, frame('result', failed)]) })
    const events: string[] = []
    const error = await apiErrorOf(streamAgentSearch('x', { onEvent: (e) => events.push(e.event) }))
    expect(error).toMatchObject({ message: 'The LLM provider returned an error', status: 502 })
    expect(events).toEqual(['run_started', 'step_started', 'result'])
  })

  it('rejects on an error event', async () => {
    const message = 'The agent stopped unexpectedly. Please try again.'
    mockApi({ [STREAM]: () => sse([started, frame('error', { status: 'error', message })]) })
    expect((await apiErrorOf(streamAgentSearch('x'))).message).toBe(message)
  })

  it('rejects when the stream ends without the answer', async () => {
    mockApi({ [STREAM]: () => sse([started, step1]) })
    expect((await apiErrorOf(streamAgentSearch('x'))).message).toBe(CONNECTION_LOST)
  })

  it('rejects when the connection breaks mid-stream', async () => {
    const stream = liveSse()
    mockApi({ [STREAM]: () => stream.response })
    const events: string[] = []
    const search = streamAgentSearch('x', { onEvent: (e) => events.push(e.event) })
    stream.send(started)
    await vi.waitFor(() => expect(events).toEqual(['run_started']))
    stream.fail()
    expect((await apiErrorOf(search)).message).toBe(CONNECTION_LOST)
  })

  it('rejects data that is not JSON', async () => {
    mockApi({ [STREAM]: () => sse(['event: step_started\ndata: {nope\n\n', result]) })
    expect((await apiErrorOf(streamAgentSearch('x'))).message).toBe('The server returned an unexpected response.')
  })

  it('skips events it does not know', async () => {
    mockApi({ [STREAM]: () => sse([frame('something_new', { x: 1 }), 'data: unnamed\n\n', result]) })
    const events: string[] = []
    await streamAgentSearch('x', { onEvent: (e) => events.push(e.event) })
    expect(events).toEqual(['result'])
  })

  it('rejects with the AbortError, cancels the body and passes nothing on after an abort', async () => {
    const stream = liveSse()
    mockApi({ [STREAM]: () => stream.response })
    const controller = new AbortController()
    const events: string[] = []
    const search = streamAgentSearch('x', { signal: controller.signal, onEvent: (e) => events.push(e.event) })
    stream.send(started)
    await vi.waitFor(() => expect(events).toEqual(['run_started']))
    controller.abort()
    await expect(search).rejects.toMatchObject({ name: 'AbortError' })
    expect(stream.cancelled).toBe(true)
    expect(events).toEqual(['run_started'])
  })

  it('reads the response to its end after the answer, instead of cutting the connection', async () => {
    const stream = liveSse()
    mockApi({ [STREAM]: () => stream.response })
    const controller = new AbortController()
    const search = streamAgentSearch('x', { signal: controller.signal })
    stream.send(started, result)
    await expect(search).resolves.toEqual({ ...agentResult, run_id: null })
    stream.send(': ping\n\n')
    stream.end()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(stream.cancelled).toBe(false)
  })

  it('still cancels the body when aborted after the answer', async () => {
    const stream = liveSse()
    mockApi({ [STREAM]: () => stream.response })
    const controller = new AbortController()
    const search = streamAgentSearch('x', { signal: controller.signal })
    stream.send(started, frame('error', { status: 'error', message: 'Stopped' }))
    expect((await apiErrorOf(search)).message).toBe('Stopped')
    controller.abort()
    await vi.waitFor(() => expect(stream.cancelled).toBe(true))
  })

  it('cancels the body when it stops reading because the data is malformed', async () => {
    const stream = liveSse()
    mockApi({ [STREAM]: () => stream.response })
    const search = streamAgentSearch('x')
    stream.send('event: step_started\ndata: {nope\n\n')
    await apiErrorOf(search)
    await vi.waitFor(() => expect(stream.cancelled).toBe(true))
  })

  it('rejects with the AbortError when aborted before the response arrives', async () => {
    mockApi({ [STREAM]: () => new Promise<Response>(() => {}) })
    const controller = new AbortController()
    const search = streamAgentSearch('x', { signal: controller.signal })
    controller.abort()
    await expect(search).rejects.toMatchObject({ name: 'AbortError' })
  })
})
