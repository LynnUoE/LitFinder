/**
 * Calls to the LitFinder API (same origin: Flask serves the app, and Vite's dev server proxies /api).
 * The agent search streams its steps and has its own reader, in stream.ts.
 */
import type {
  AgentRunResult,
  AnalysisResult,
  CollectionDetailResult,
  CollectionResult,
  CollectionsResult,
  DeletedResult,
  HealthResult,
  HistoryResult,
  ImportResult,
  Me,
  Paper,
  Provider,
  PublicationResult,
  SavedIdsResult,
  SavedListResult,
  SavedResult,
  SearchOptions,
  SearchResult,
  SuccessResult,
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
// The user the token was issued to
let csrfUser: number | null = null

/** The signed-in session's CSRF token, sent on every write, and the id of the user it belongs to */
export function setCsrfToken(token: string | null, userId: number | null = null): void {
  csrfToken = token
  csrfUser = token === null ? null : userId
}

/**
 * After a write was refused for an out-of-date CSRF token (the session was replaced, say by signing
 * in again in another tab): ask who is signed in now. 'retry' when `sentFor`, the user the write was
 * sent for, is still signed in (with a new token), 'signed-out' when nobody is, 'give-up' otherwise
 * (another user, or no answer).
 */
export type CsrfRecovery = (sentFor: number | null) => Promise<'retry' | 'signed-out' | 'give-up'>

let csrfRecovery: CsrfRecovery | null = null

/** Set by the sign-in state, which can ask /api/me again */
export function setCsrfRecovery(recover: CsrfRecovery | null): void {
  csrfRecovery = recover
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
 *
 * A write refused for an out-of-date CSRF token is sent once more after the token is renewed (see
 * CsrfRecovery), never more: a second refusal is thrown.
 */
export async function apiRequest<T>(path: string, init: ApiRequestInit = {}): Promise<T> {
  const method = (init.method ?? 'GET').toUpperCase()
  const write = method !== 'GET' && method !== 'HEAD'
  // Who the write is for: a retry may only ever go to the same user
  const sentToken = csrfToken
  const sentFor = csrfUser
  try {
    return await send<T>(path, method, init)
  } catch (error) {
    const stale = write && error instanceof ApiError && error.status === 403 && error.code === 'csrf'
    if (!stale || !csrfRecovery || init.signal?.aborted) throw error
    const outcome = await csrfRecovery(sentFor)
    if (outcome === 'signed-out') throw new ApiError('Sign in to continue.', 401, 'unauthenticated')
    if (outcome !== 'retry' || csrfToken === sentToken || csrfUser !== sentFor) throw error
    return send<T>(path, method, init)
  }
}

async function send<T>(path: string, method: string, init: ApiRequestInit): Promise<T> {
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

// ---------------------------------------------------------------- accounts

/** Whether sign-in is available, who is signed in, and their CSRF token */
function me(signal?: AbortSignal): Promise<Me> {
  return apiRequest<Me>('/me', { signal })
}

/** Sign out in this browser */
function logout(): Promise<SuccessResult> {
  return apiRequest<SuccessResult>('/auth/logout', { method: 'POST' })
}

/** Where a sign-in link goes: the provider's page, then back to `next`, a path on this site */
export function signInUrl(provider: Provider, next: string): string {
  return `/api/auth/${provider}/login?next=${encodeURIComponent(next)}`
}

/** Delete the signed-in account and everything saved in it */
function deleteAccount(): Promise<SuccessResult> {
  return apiRequest<SuccessResult>('/me', { method: 'DELETE' })
}

// ---------------------------------------------------------------- the signed-in user's library

const saved = {
  /** Every saved paper with its snapshot, newest first */
  list: (signal?: AbortSignal) => apiRequest<SavedListResult>('/saved', { signal }),
  /** Just which papers are saved: {saved_id, paper_id}, newest first */
  ids: (signal?: AbortSignal) => apiRequest<SavedIdsResult>('/saved/ids', { signal }),
  /** One saved paper by its saved_id */
  get: (savedId: number, signal?: AbortSignal) => apiRequest<SavedResult>(`/saved/${savedId}`, { signal }),
  /** Save a paper (saving it again refreshes its snapshot) */
  save: (paper: Paper) => apiRequest<SavedResult>('/saved', { method: 'POST', body: { paper } }),
  remove: (savedId: number) => apiRequest<SuccessResult>(`/saved/${savedId}`, { method: 'DELETE' }),
  clear: () => apiRequest<DeletedResult>('/saved', { method: 'DELETE' }),
  /** Save up to 100 papers at once, keeping each one's saved_at */
  importPapers: (papers: Paper[]) => apiRequest<ImportResult>('/saved/import', { method: 'POST', body: { papers } }),
}

const collections = {
  list: (signal?: AbortSignal) => apiRequest<CollectionsResult>('/collections', { signal }),
  create: (name: string) => apiRequest<CollectionResult>('/collections', { method: 'POST', body: { name } }),
  /** A collection and its papers, the most recently added first */
  get: (id: number, signal?: AbortSignal) => apiRequest<CollectionDetailResult>(`/collections/${id}`, { signal }),
  rename: (id: number, name: string) =>
    apiRequest<CollectionResult>(`/collections/${id}`, { method: 'PATCH', body: { name } }),
  remove: (id: number) => apiRequest<SuccessResult>(`/collections/${id}`, { method: 'DELETE' }),
  addPaper: (id: number, savedId: number) =>
    apiRequest<SuccessResult>(`/collections/${id}/papers/${savedId}`, { method: 'PUT' }),
  removePaper: (id: number, savedId: number) =>
    apiRequest<SuccessResult>(`/collections/${id}/papers/${savedId}`, { method: 'DELETE' }),
}

const history = {
  /** Searches, newest first; pass next_before as `before` for the next page */
  list: (options: { limit?: number; before?: number | null } = {}, signal?: AbortSignal) => {
    const params = new URLSearchParams()
    if (options.limit) params.set('limit', String(options.limit))
    if (options.before) params.set('before', String(options.before))
    const query = params.toString()
    return apiRequest<HistoryResult>(query ? `/history?${query}` : '/history', { signal })
  },
  remove: (id: number) => apiRequest<SuccessResult>(`/history/${id}`, { method: 'DELETE' }),
  clear: () => apiRequest<DeletedResult>('/history', { method: 'DELETE' }),
}

/** A saved agent answer, from the history */
function agentRun(runId: number, signal?: AbortSignal): Promise<AgentRunResult> {
  return apiRequest<AgentRunResult>(`/agent-runs/${runId}`, { signal })
}

export const api = {
  search,
  publication,
  analyze,
  health,
  me,
  logout,
  deleteAccount,
  saved,
  collections,
  history,
  agentRun,
}
