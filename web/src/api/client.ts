/**
 * Calls to the LitFinder API (same origin: Flask serves the app, and Vite's dev server proxies /api).
 * The agent search streams its steps and has its own reader, in stream.ts.
 */
import type {
  AnalysisResult,
  HealthResult,
  PublicationResult,
  SearchOptions,
  SearchResult,
} from './types'

/** A failed API call, carrying the server's message and, when it sent them, its error code and retry delay */
export class ApiError extends Error {
  status: number
  code?: string
  /** Seconds until a retry can succeed (429 and 503 busy) */
  retryAfter?: number

  constructor(message: string, status: number, code?: string, retryAfter?: number) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
  }
}

let csrfToken: string | null = null

/** The signed-in session's CSRF token, sent on every write */
export function setCsrfToken(token: string | null): void {
  csrfToken = token
}

export interface ApiRequestInit {
  method?: string
  body?: unknown
  signal?: AbortSignal
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The JSON object in a response body, or null for anything else (a proxy's error page, say) */
async function jsonBodyOf(response: Response, signal?: AbortSignal): Promise<Record<string, unknown> | null> {
  const parsed: unknown = await response.json().catch((error: unknown) => {
    if (signal?.aborted) throw error // An abort during the download still rejects
    return null
  })
  return isRecord(parsed) ? parsed : null
}

/** The ApiError for a failed response: the server's message, code and retry delay when it sent them */
function apiErrorFor(response: Response, body: Record<string, unknown> | null): ApiError {
  const message =
    typeof body?.message === 'string' && body.message
      ? body.message
      : `The server returned an error (HTTP ${response.status}).`
  const retryAfter = typeof body?.retry_after === 'number' ? body.retry_after : undefined
  return new ApiError(
    message,
    response.status,
    typeof body?.code === 'string' ? body.code : undefined,
    retryAfter ?? (Number(response.headers.get('Retry-After')) || undefined),
  )
}

/**
 * The ApiError for a response that is not what the caller expected (an error status, an error
 * body, or a different kind of body), read from its JSON body when it has one
 */
export async function unexpectedResponseError(response: Response, signal?: AbortSignal): Promise<ApiError> {
  const body = await jsonBodyOf(response, signal)
  if (!response.ok || body?.status === 'error') return apiErrorFor(response, body)
  return new ApiError('The server returned an unexpected response.', response.status)
}

/**
 * fetch `/api${path}` and return the JSON body. Throws ApiError on an HTTP error or a
 * `{"status": "error"}` body; an aborted or unreachable request rejects with fetch's own error.
 */
export async function apiRequest<T>(path: string, init: ApiRequestInit = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase()
  const headers: Record<string, string> = { Accept: 'application/json' }
  const hasBody = init.body !== undefined
  if (hasBody) headers['Content-Type'] = 'application/json'
  if (csrfToken && method !== 'GET' && method !== 'HEAD') headers['X-CSRF-Token'] = csrfToken

  const response = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers,
    body: hasBody ? JSON.stringify(init.body) : undefined,
    signal: init.signal,
  })
  const body = await jsonBodyOf(response, init.signal)
  if (!response.ok || body?.status === 'error') throw apiErrorFor(response, body)
  if (body === null) throw new ApiError('The server returned an unexpected response.', response.status)
  return body as T
}

/** Pipeline search */
function search(query: string, options: SearchOptions, signal?: AbortSignal): Promise<SearchResult> {
  return apiRequest<SearchResult>('/search', { method: 'POST', body: { query, options }, signal })
}

/** One paper by OpenAlex ID or DOI, with its most-cited references */
function publication(id: string, signal?: AbortSignal): Promise<PublicationResult> {
  return apiRequest<PublicationResult>(`/publication/${encodeURIComponent(id)}`, { signal })
}

/** LLM reading notes for one paper (one LLM call) */
function analyze(id: string, signal?: AbortSignal): Promise<AnalysisResult> {
  return apiRequest<AnalysisResult>(`/publication/${encodeURIComponent(id)}/analyze`, { signal })
}

function health(signal?: AbortSignal): Promise<HealthResult> {
  return apiRequest<HealthResult>('/health_check', { signal })
}

export const api = { search, publication, analyze, health }
