/**
 * Request and response shapes of the LitFinder API.
 *
 * The search, agent, publication, analysis and health shapes are what the Flask backend returns
 * today; the account, library and stream shapes follow the API contract for those endpoints.
 */

// ---------------------------------------------------------------- shared

export type SearchMode = 'search' | 'agent'

/** A paper as the API returns it. The first block is the saved-paper snapshot. */
export interface Paper {
  id: string
  title: string | null
  authors: string[]
  publication_date: string | null
  journal: string | null
  abstract: string | null
  doi: string | null
  url: string | null
  citations: number | null
  open_access: boolean | null
  type: string | null
  /** Search and detail responses */
  topic_matches?: Record<string, number>
  relevance_score?: number
  analysis?: unknown
  /** Agent answers: why the agent picked this paper */
  agent_reason?: string
  /** Added by the results page: the paper's position in the server's order */
  rank?: number
  /** Papers saved in this browser */
  saved_at?: string
}

export type ErrorCode =
  | 'validation'
  | 'unauthenticated'
  | 'csrf'
  | 'not_found'
  | 'conflict'
  | 'limit'
  | 'too_large'
  | 'rate_limited'
  | 'accounts_disabled'
  | 'unavailable'
  | 'busy'

export interface ErrorBody {
  status: 'error'
  message: string
  code?: ErrorCode
  /** Seconds, on 429 and 503 busy */
  retry_after?: number
}

export interface SuccessResult {
  status: 'success'
}

// ---------------------------------------------------------------- pipeline search

export interface SearchOptions {
  max_results?: number
  from_year?: number
  to_year?: number
  min_citations?: number
  publication_types?: string[]
  open_access_only?: boolean
}

export interface SearchRequest {
  query: string
  options: SearchOptions
}

/** What recall searched for (metadata.recall) */
export interface RecallPlan {
  strategy: string
  queries: string[]
  semantic_query: string | null
  citation_expansion: boolean
}

export interface SearchResult {
  status: 'success'
  original_query: string
  structured_query: Record<string, unknown>
  results: Paper[]
  metadata: {
    total_results: number
    returned_results: number
    from_year: number | null
    to_year: number | null
    recall: RecallPlan | null
    processing_time: number
  }
  response_time: number
}

// ---------------------------------------------------------------- agent search

export interface AgentRequest {
  query: string
  options: { max_steps?: number }
}

export interface AgentUsage {
  prompt_tokens: number
  completion_tokens: number
  llm_calls: number
}

/** One tool call in agent.trace */
export interface TraceEntry {
  step: number
  tool: string
  /** The parsed JSON arguments, or the raw string when they weren't valid JSON */
  arguments: Record<string, unknown> | string
  /** A summary such as "8 papers", or "error: ..." */
  result: string
  duration_ms: number
}

export interface AgentAuthor {
  author_id: string
  name: string | null
  institution: string | null
  works_count: number
  citations: number
  h_index: number | null
  top_topics: string[]
  reason: string
}

export interface AgentInfo {
  model: string
  steps: number
  trace: TraceEntry[]
  usage: AgentUsage
  dropped_ids?: string[]
  remapped_ids?: string[]
}

export interface AgentResult {
  status: 'success'
  original_query: string
  summary: string
  results: Paper[]
  authors: AgentAuthor[]
  agent: AgentInfo
  metadata: { total_results: number; processing_time: number }
  response_time: number
  /** The stored run, for signed-in users of the stream endpoint */
  run_id?: number | null
}

/** The agent's 502 body: the run failed, but its trace and usage are reported */
export interface AgentErrorResult extends ErrorBody {
  original_query: string
  results: Paper[]
  agent: AgentInfo
  metadata: { total_results: number; processing_time: number }
  response_time?: number
  run_id?: number | null
}

/** Events of POST /api/agent-search/stream */
export type AgentEvent =
  | { event: 'run_started'; data: { model: string; max_steps: number } }
  | { event: 'step_started'; data: { step: number; final: boolean } }
  | { event: 'llm_finished'; data: { step: number; tool_calls: number; usage: AgentUsage } }
  | {
      event: 'tool_started'
      data: { step: number; call_id: string; tool: string; arguments: Record<string, unknown> | string }
    }
  | { event: 'tool_finished'; data: TraceEntry & { call_id: string; preview: string[] } }
  | { event: 'result'; data: AgentResult | AgentErrorResult }
  | { event: 'error'; data: ErrorBody }

// ---------------------------------------------------------------- one paper

/** A key reference on the detail page */
export interface PublicationReference {
  id: string
  title: string
  authors: string[]
  publication_date: string | null
  journal: string | null
  citations: number
}

export interface PublicationResult {
  status: 'success'
  publication: Paper
  /** null when the references request failed */
  references: PublicationReference[] | null
  response_time: number
}

export interface Analysis {
  primary_topics: string[]
  key_findings: string[]
  methodology: string[]
  practical_applications: string[]
  technical_complexity: number
  citation_context: string
  knowledge_gaps: string[]
  temporal_context: string
  timestamp: string
}

export interface AnalysisResult {
  status: 'success'
  publication_id: string
  analysis: Analysis
  response_time: number
}

// ---------------------------------------------------------------- health

export type HealthCheck =
  | { status: 'ok'; checked_at: string }
  | { status: 'invalid_key' | 'unknown' | 'error'; checked_at: string; message: string }
  | { status: 'not_checked' | 'not_configured' }

export interface HealthResult {
  status: 'healthy' | 'unhealthy'
  timestamp: string
  version: string
  checks: { llm: HealthCheck; db?: HealthCheck }
  stats: {
    total_requests: number
    successful_requests: number
    failed_requests: number
    average_response_time: number
  }
  usage: Record<string, { today: number; per_day: number }> | null
}

// ---------------------------------------------------------------- accounts

export type Provider = 'github' | 'google'

export interface User {
  id: number
  name: string
  login: string | null
  provider: Provider
  avatar_url: string | null
  created_at: string
}

/** GET /api/me */
export interface Me {
  status: 'success'
  accounts_enabled: boolean
  providers: Provider[]
  user: User | null
  csrf_token: string | null
}

// ---------------------------------------------------------------- library

/** Search filters as stored in the history */
export interface Filters {
  from_year?: number
  to_year?: number
  min_citations?: number
  publication_types?: string[]
  open_access_only?: true
}

export interface SavedPaper {
  saved_id: number
  paper_id: string
  saved_at: string
  collection_ids: number[]
  paper: Paper
}

export interface Collection {
  id: number
  name: string
  paper_count: number
  created_at: string
}

export interface HistoryEntry {
  id: number
  mode: SearchMode
  query: string
  filters: Filters
  result_count: number
  agent_run_id: number | null
  created_at: string
}

export interface SavedListResult {
  status: 'success'
  papers: SavedPaper[]
}

export interface SavedIdsResult {
  status: 'success'
  saved: { saved_id: number; paper_id: string }[]
}

export interface SavedResult {
  status: 'success'
  saved: SavedPaper
}

export interface SaveRequest {
  paper: Paper
}

/** Papers saved in the browser, each with its saved_at */
export interface ImportRequest {
  papers: Paper[]
}

export interface ImportResult {
  status: 'success'
  imported: number
  duplicates: number
  invalid: number
  over_limit: number
}

export interface DeletedResult {
  status: 'success'
  deleted: number
}

export interface CollectionsResult {
  status: 'success'
  collections: Collection[]
}

export interface CollectionResult {
  status: 'success'
  collection: Collection
}

export interface CollectionDetailResult {
  status: 'success'
  collection: Collection
  papers: SavedPaper[]
}

export interface CollectionRequest {
  name: string
}

export interface HistoryResult {
  status: 'success'
  entries: HistoryEntry[]
  next_before: number | null
}

export interface AgentRunResult {
  status: 'success'
  run: {
    id: number
    created_at: string
    query: string
    result: AgentResult & { run_id: number }
  }
}
