/**
 * Calls to the LitFinder API (same origin: Flask serves the app, and Vite's dev server proxies /api).
 */
import type {
  AgentResult,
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
  // A non-JSON body (a proxy's error page, say) reads as null; an abort during the download still rejects
  const parsed: unknown = await response.json().catch((error: unknown) => {
    if (init.signal?.aborted) throw error
    return null
  })
  const body = isRecord(parsed) ? parsed : null

  if (!response.ok || body?.status === 'error') {
    const message =
      typeof body?.message === 'string' && body.message
        ? body.message
        : `The server returned an error (HTTP ${response.status}).`
    const retryAfter = typeof body?.retry_after === 'number' ? body.retry_after : undefined
    throw new ApiError(
      message,
      response.status,
      typeof body?.code === 'string' ? body.code : undefined,
      retryAfter ?? (Number(response.headers.get('Retry-After')) || undefined),
    )
  }
  if (body === null) throw new ApiError('The server returned an unexpected response.', response.status)
  return body as T
}

/** Pipeline search */
function search(query: string, options: SearchOptions, signal?: AbortSignal): Promise<SearchResult> {
  return apiRequest<SearchResult>('/search', { method: 'POST', body: { query, options }, signal })
}

/** Agent search: the LLM plans and runs the searches itself */
function agentSearch(query: string, signal?: AbortSignal): Promise<AgentResult> {
  return apiRequest<AgentResult>('/agent-search', { method: 'POST', body: { query, options: {} }, signal })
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

export const api = { search, agentSearch, publication, analyze, health }
