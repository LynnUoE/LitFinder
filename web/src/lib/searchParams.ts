/**
 * A search is described by URL parameters, so results pages can be bookmarked, shared and reloaded:
 *   q      the request text
 *   mode   "agent" for agent search (default: pipeline search)
 *   from, to, minc, type, oa   pipeline filters
 */
import type { SearchMode, SearchOptions } from '../api/types'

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

/** /results?... for a search; agent mode drops the filters, which the agent doesn't use */
export function resultsUrl(search: Pick<Search, 'query' | 'mode'> & Partial<Search>): string {
  const params = new URLSearchParams({ q: search.query })
  if (search.mode === 'agent') {
    params.set('mode', 'agent')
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
