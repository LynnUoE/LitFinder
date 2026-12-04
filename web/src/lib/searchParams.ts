/**
 * A search is described by URL parameters, so results pages can be bookmarked, shared and reloaded:
 *   q      the request text
 *   mode   "agent" for agent search (default: pipeline search)
 *   from, to, minc, type, oa   pipeline filters
 *   run    an agent answer saved in the signed-in user's history, shown instead of searching again
 */
import type { Filters, HistoryEntry, SearchMode, SearchOptions } from '../api/types'
import { formatNumber, typeLabel } from './format'

export interface Search {
  query: string
  mode: SearchMode
  fromYear: number | null
  toYear: number | null
  minCitations: number | null
  type: string
  openAccess: boolean
}

/** Read a search from URL parameters */
export function searchFromParams(params: URLSearchParams): Search {
  const int = (key: string): number | null => {
    const value = parseInt(params.get(key) ?? '', 10)
    return Number.isFinite(value) ? value : null
  }
  return {
    query: (params.get('q') || '').trim(),
    mode: params.get('mode') === 'agent' ? 'agent' : 'search',
    fromYear: int('from'),
    toYear: int('to'),
    minCitations: int('minc'),
    type: params.get('type') || '',
    openAccess: params.get('oa') === '1',
  }
}

/**
 * /results?... for a search; agent mode drops the filters, which the agent doesn't use. `run`
 * opens a saved agent answer (agent mode only).
 */
export function resultsUrl(search: Pick<Search, 'query' | 'mode'> & Partial<Search> & { run?: number | null }): string {
  const params = new URLSearchParams({ q: search.query })
  if (search.mode === 'agent') {
    params.set('mode', 'agent')
    if (search.run) params.set('run', String(search.run))
  } else {
    if (search.fromYear) params.set('from', String(search.fromYear))
    if (search.toYear) params.set('to', String(search.toYear))
    if (search.minCitations) params.set('minc', String(search.minCitations))
    if (search.type) params.set('type', search.type)
    if (search.openAccess) params.set('oa', '1')
  }
  return `/results?${params}`
}

export function hasFilters(search: Search): boolean {
  return Boolean(search.fromYear || search.toYear || search.minCitations || search.type || search.openAccess)
}

/** The options POST /api/search takes for a pipeline search */
export function pipelineOptions(search: Search): SearchOptions {
  const options: SearchOptions = { max_results: 20 }
  if (search.fromYear) options.from_year = search.fromYear
  if (search.toYear) options.to_year = search.toYear
  if (search.minCitations) options.min_citations = search.minCitations
  if (search.type) options.publication_types = [search.type]
  if (search.openAccess) options.open_access_only = true
  return options
}

/**
 * The saved agent answer a results URL asks for: its id, 'invalid' for a `run` that can't be one
 * (the page then says the answer isn't available, rather than searching), or null for none
 */
export function runFromParams(params: URLSearchParams): number | 'invalid' | null {
  const run = params.get('run')
  if (run === null || params.get('mode') !== 'agent') return null
  return /^[1-9][0-9]{0,17}$/.test(run) ? Number(run) : 'invalid'
}

/** A search from the history, with its filters, and its saved answer if it is an agent search that has one */
export function searchFromHistory(entry: HistoryEntry): Search & { run: number | null } {
  const { filters } = entry
  const positive = (value: unknown): number | null =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
  const agent = entry.mode === 'agent'
  return {
    query: entry.query,
    mode: entry.mode,
    fromYear: agent ? null : positive(filters.from_year),
    toYear: agent ? null : positive(filters.to_year),
    minCitations: agent ? null : positive(filters.min_citations),
    type: agent || !Array.isArray(filters.publication_types) ? '' : (filters.publication_types[0] ?? ''),
    openAccess: !agent && filters.open_access_only === true,
    run: agent ? entry.agent_run_id : null,
  }
}

/** A history entry's filters as chips: "2019–2024", "≥ 50 citations", "Review", "Open access" */
export function filterChips(filters: Filters): string[] {
  const chips: string[] = []
  const { from_year: from, to_year: to } = filters
  if (from && to) chips.push(`${from}–${to}`)
  else if (from) chips.push(`From ${from}`)
  else if (to) chips.push(`Until ${to}`)
  if (filters.min_citations) chips.push(`≥ ${formatNumber(filters.min_citations)} citations`)
  for (const type of filters.publication_types ?? []) chips.push(typeLabel(type) ?? type)
  if (filters.open_access_only) chips.push('Open access')
  return chips
}
