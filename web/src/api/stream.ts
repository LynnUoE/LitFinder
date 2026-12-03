/**
 * The agent search, streamed: POST /api/agent-search/stream answers with Server-Sent Events, one
 * per step the agent takes, and ends with the body POST /api/agent-search would return.
 *
 * It is read with fetch, not EventSource: the request is a POST (the query stays out of URLs),
 * errors before the stream starts (400, 429, 503 busy) are plain JSON with their status, and
 * nothing reconnects on its own, which would start and pay for a second run.
 */
import { ApiError, unexpectedResponseError } from './client'
import type { AgentErrorResult, AgentEvent, AgentResult } from './types'

/** One Server-Sent Event: its name ("message" when the frame has none) and its data lines, joined */
export interface SseMessage {
  event: string
  data: string
}

/**
 * The events in a text/event-stream body, as they arrive. Frames and characters may be split
 * across chunks anywhere; lines end in LF or CRLF; `:` comments (the server's pings) are skipped,
 * and so is a frame without data. Aborting `signal` cancels the body and rejects with its reason.
 */
export async function* readSse(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<SseMessage> {
  const reader = body.getReader()
  const onAbort = () => {
    reader.cancel(signal?.reason).catch(() => {})
  }
  signal?.addEventListener('abort', onAbort, { once: true })
  // One decoder for the whole body: with {stream: true} it keeps the bytes of a character split
  // across two chunks until the rest arrives
  const decoder = new TextDecoder()
  let pending = '' // Text after the last line break
  let event = ''
  let data: string[] = []
  try {
    signal?.throwIfAborted()
    for (;;) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      const text = done ? decoder.decode() : decoder.decode(value, { stream: true })
      if (!text.includes('\n') && !done) {
        pending += text
        continue
      }
      const lines = (pending + text).split('\n')
      pending = lines.pop() ?? ''
      for (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
        if (line === '') {
          // A blank line ends the frame
          if (data.length) yield { event: event || 'message', data: data.join('\n') }
          event = ''
          data = []
          continue
        }
        if (line.startsWith(':')) continue // A comment, such as ": ping"
        const colon = line.indexOf(':')
        const field = colon < 0 ? line : line.slice(0, colon)
        let fieldValue = colon < 0 ? '' : line.slice(colon + 1)
        if (fieldValue.startsWith(' ')) fieldValue = fieldValue.slice(1)
        if (field === 'event') event = fieldValue
        else if (field === 'data') data.push(fieldValue)
        // id and retry only matter to EventSource's reconnects, which this reader never makes
      }
      // A frame the stream cut off before its blank line is incomplete: it is dropped
      if (done) return
    }
  } finally {
    signal?.removeEventListener('abort', onAbort)
    reader.cancel().catch(() => {}) // Closes the connection when the caller stops early
  }
}

export interface StreamAgentSearchOptions {
  signal?: AbortSignal
  /** Called for every event, the closing result or error included, in the order they arrive */
  onEvent?: (event: AgentEvent) => void
}

const AGENT_EVENTS: ReadonlySet<string> = new Set<AgentEvent['event']>([
  'run_started',
  'step_started',
  'llm_finished',
  'tool_started',
  'tool_finished',
  'result',
  'error',
])

export const CONNECTION_LOST = 'The connection to the server was lost before the agent finished.'

/**
 * Run an agent search and stream its steps to `onEvent`. Resolves with the agent's answer, the
 * same body POST /api/agent-search returns. Rejects with an ApiError when the server refuses the
 * search (with its status, code and retry delay), when the run fails (the agent's error body or
 * an error event), or when the stream ends before the answer; an abort rejects with the AbortError.
 */
export async function streamAgentSearch(
  query: string,
  { signal, onEvent }: StreamAgentSearchOptions = {},
): Promise<AgentResult> {
  const response = await fetch('/api/agent-search/stream', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { Accept: 'text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, options: {} }),
    signal,
  })
  const type = response.headers.get('Content-Type') ?? ''
  if (!response.ok || !type.startsWith('text/event-stream')) throw await unexpectedResponseError(response, signal)
  if (!response.body) throw new ApiError(CONNECTION_LOST, response.status)

  const messages = readSse(response.body, signal)
  let ended = false // The closing event arrived
  try {
    for (;;) {
      let next: IteratorResult<SseMessage>
      try {
        next = await messages.next()
      } catch (error) {
        if (signal?.aborted) throw error
        throw new ApiError(CONNECTION_LOST, response.status) // The connection broke mid-stream
      }
      if (next.done) break
      const { event: name, data: text } = next.value
      if (!AGENT_EVENTS.has(name)) continue // An event this client doesn't know yet
      let data: unknown
      try {
        data = JSON.parse(text)
      } catch {
        throw new ApiError('The server returned an unexpected response.', response.status)
      }
      signal?.throwIfAborted()
      const event = { event: name, data } as AgentEvent
      onEvent?.(event)
      if (event.event === 'result' || event.event === 'error') {
        // The server ends the response right after this event: read that end rather than cut the
        // connection, so the request completes normally (an abort still cancels it)
        ended = true
        void drain(messages)
        if (event.event === 'error') throw new ApiError(messageOf(event.data, 'The agent stopped unexpectedly.'), 500)
        return resultOf(event.data)
      }
    }
  } finally {
    // Stopped early (an abort, a broken or malformed stream): close the connection
    if (!ended) void messages.return(undefined)
  }
  signal?.throwIfAborted()
  throw new ApiError(CONNECTION_LOST, response.status)
}

/** Read whatever follows the closing event, ignoring it */
async function drain(messages: AsyncGenerator<SseMessage>): Promise<void> {
  try {
    while (!(await messages.next()).done) {
      // Nothing comes after the closing event
    }
  } catch {
    // Aborted or broken after the answer arrived: nothing is lost
  }
}

/** The answer, or the ApiError the JSON endpoint's 502 would have given for the agent's error body */
function resultOf(body: AgentResult | AgentErrorResult): AgentResult {
  if (typeof body !== 'object' || body === null || body.status !== 'success') {
    throw new ApiError(messageOf(body, 'The agent search failed.'), 502)
  }
  return body
}

function messageOf(body: unknown, fallback: string): string {
  const message = typeof body === 'object' && body !== null ? (body as { message?: unknown }).message : undefined
  return typeof message === 'string' && message ? message : fallback
}
