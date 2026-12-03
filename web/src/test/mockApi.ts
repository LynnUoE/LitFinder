/**
 * A fetch stub for tests: routes like "POST /api/search" or "GET /api/publication/:id" map to
 * handlers that return Responses. Aborting a request rejects it with an AbortError, as fetch does:
 * the fetch itself while the handler is pending, and the body (reads, json(), text()) after that.
 */
import { vi } from 'vitest'

export interface MockRequest {
  method: string
  /** The path without the query string, e.g. /api/search */
  path: string
  query: URLSearchParams
  /** The parsed JSON body, or undefined */
  body: unknown
  headers: Headers
  /** Values of the route's :param segments, decoded */
  params: Record<string, string>
  credentials?: RequestCredentials
}

export type MockHandler = (request: MockRequest) => Response | Promise<Response>

interface CompiledRoute {
  method: string
  pattern: RegExp
  names: string[]
  handler: MockHandler
}

function compile(key: string, handler: MockHandler): CompiledRoute {
  const [method, path] = key.trim().split(/\s+/)
  if (!method || !path) throw new Error(`mockApi: write routes as "METHOD /api/path", not "${key}"`)
  const names: string[] = []
  const source = path
    .split('/')
    .map((segment) => {
      if (!segment.startsWith(':')) return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      names.push(segment.slice(1))
      return '([^/]+)'
    })
    .join('/')
  return { method: method.toUpperCase(), pattern: new RegExp(`^${source}$`), names, handler }
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('This operation was aborted', 'AbortError')
}

/** The same response, with a body that errors with the AbortError once `signal` aborts, as fetch's does */
function abortableBody(response: Response, signal: AbortSignal): Response {
  if (!response.body) return response
  const source = response.body.getReader()
  let onAbort = () => {}
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        controller.error(abortError(signal))
        source.cancel(abortError(signal)).catch(() => {})
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    },
    async pull(controller) {
      const { done, value } = await source.read()
      if (signal.aborted) return // the stream has already errored
      if (done) {
        signal.removeEventListener('abort', onAbort)
        controller.close()
      } else {
        controller.enqueue(value)
      }
    },
    cancel(reason) {
      signal.removeEventListener('abort', onAbort)
      return source.cancel(reason)
    },
  })
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
}

/**
 * Replace the global fetch. Returns `calls` (every request, in order) and the mock itself.
 * A request no route matches rejects, so a missing route fails the test loudly.
 */
export function mockApi(routes: Record<string, MockHandler>) {
  const compiled = Object.entries(routes).map(([key, handler]) => compile(key, handler))
  const calls: MockRequest[] = []

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const url = new URL(href, 'http://localhost')
    const method = (init.method ?? 'GET').toUpperCase()
    const text = typeof init.body === 'string' ? init.body : undefined
    const request: MockRequest = {
      method,
      path: url.pathname,
      query: url.searchParams,
      body: text === undefined ? undefined : JSON.parse(text),
      headers: new Headers(init.headers),
      params: {},
      credentials: init.credentials,
    }
    calls.push(request)

    const signal = init.signal
    if (signal?.aborted) throw abortError(signal)

    for (const route of compiled) {
      const match = route.method === method ? route.pattern.exec(url.pathname) : null
      if (!match) continue
      route.names.forEach((name, i) => {
        request.params[name] = decodeURIComponent(match[i + 1])
      })
      return new Promise<Response>((resolve, reject) => {
        const onAbort = () => {
          if (signal) reject(abortError(signal))
        }
        signal?.addEventListener('abort', onAbort, { once: true })
        Promise.resolve()
          .then(() => route.handler(request))
          .then((response) => resolve(signal ? abortableBody(response, signal) : response), reject)
          .finally(() => signal?.removeEventListener('abort', onAbort))
      })
    }
    throw new Error(`mockApi: no route for ${method} ${url.pathname}`)
  })

  vi.stubGlobal('fetch', fetchMock)
  return { calls, fetch: fetchMock }
}

/** A JSON response */
export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  })
}

/** One Server-Sent Events frame: `event: name` and its JSON data, then a blank line */
export function frame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

export interface SseOptions {
  /** Wait this long before each chunk */
  delayMs?: number
  /** Send each frame as two chunks, cut in the middle of its first line */
  splitMidLine?: boolean
  /** Join every frame, then cut the encoded bytes at this offset (it may fall inside a character) */
  splitBytes?: number
}

/** A 200 text/event-stream response whose body streams `frames` (raw frame text, see frame()) */
export function sse(frames: string[], options: SseOptions = {}): Response {
  const encoder = new TextEncoder()
  let chunks: Uint8Array[]
  if (options.splitBytes !== undefined) {
    const bytes = encoder.encode(frames.join(''))
    chunks = [bytes.slice(0, options.splitBytes), bytes.slice(options.splitBytes)]
  } else if (options.splitMidLine) {
    chunks = frames.flatMap((text) => {
      const lineEnd = text.indexOf('\n')
      const cut = Math.max(1, Math.floor((lineEnd > 0 ? lineEnd : text.length) / 2))
      return [encoder.encode(text.slice(0, cut)), encoder.encode(text.slice(cut))]
    })
  } else {
    chunks = frames.map((text) => encoder.encode(text))
  }

  let index = 0
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs))
      if (index < chunks.length) controller.enqueue(chunks[index++])
      else controller.close()
    },
  })
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

/**
 * A 200 text/event-stream response the test feeds as it goes: send() writes raw frame text (see
 * frame()), end() closes the body and fail() breaks it, like a dropped connection. `cancelled`
 * turns true once the client cancels the body or aborts the request.
 */
export function liveSse() {
  const encoder = new TextEncoder()
  let source!: ReadableStreamDefaultController<Uint8Array>
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller
    },
    cancel() {
      cancelled = true
    },
  })
  return {
    response: new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    send: (...frames: string[]) => frames.forEach((text) => source.enqueue(encoder.encode(text))),
    end: () => source.close(),
    fail: () => source.error(new TypeError('network error')),
    get cancelled() {
      return cancelled
    },
  }
}
