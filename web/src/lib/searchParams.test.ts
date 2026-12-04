import { describe, expect, it } from 'vitest'
import { historyEntry } from '../test/fixtures'
import {
  filterChips,
  hasFilters,
  pipelineOptions,
  resultsUrl,
  runFromParams,
  searchFromHistory,
  searchFromParams,
  type Search,
} from './searchParams'

const params = (query: string) => new URLSearchParams(query)

const full: Search = {
  query: 'graph neural networks for molecules',
  mode: 'search',
  fromYear: 2019,
  toYear: 2024,
  minCitations: 50,
  type: 'journal-article',
  openAccess: true,
}

describe('searchFromParams and resultsUrl', () => {
  it('round-trips every parameter', () => {
    const url = resultsUrl(full)
    expect(url).toBe('/results?q=graph+neural+networks+for+molecules&from=2019&to=2024&minc=50&type=journal-article&oa=1')
    expect(searchFromParams(params(url.slice(url.indexOf('?'))))).toEqual(full)
  })

  it('round-trips a plain search', () => {
    const plain: Search = { ...full, fromYear: null, toYear: null, minCitations: null, type: '', openAccess: false }
    expect(resultsUrl(plain)).toBe('/results?q=graph+neural+networks+for+molecules')
    expect(searchFromParams(params('?q=graph+neural+networks+for+molecules'))).toEqual(plain)
  })

  it('drops the filters in agent mode', () => {
    expect(resultsUrl({ ...full, mode: 'agent' })).toBe('/results?q=graph+neural+networks+for+molecules&mode=agent')
  })

  it('trims the query and treats any mode but "agent" as search', () => {
    expect(searchFromParams(params('?q=%20%20speculative%20decoding%20&mode=Agent'))).toMatchObject({
      query: 'speculative decoding',
      mode: 'search',
    })
    expect(searchFromParams(params('?q=x&mode=agent')).mode).toBe('agent')
    expect(searchFromParams(params('')).query).toBe('')
  })

  it('reads numbers with parseInt rules', () => {
    const search = searchFromParams(params('?q=x&from=2020abc&to=abc&minc=-5'))
    expect(search.fromYear).toBe(2020)
    expect(search.toYear).toBeNull()
    expect(search.minCitations).toBe(-5)
    expect(searchFromParams(params('?q=x&from=0')).fromYear).toBe(0)
    expect(searchFromParams(params('?q=x&from=')).fromYear).toBeNull()
  })

  it('leaves zero out of the URL', () => {
    expect(resultsUrl({ ...full, fromYear: 0, minCitations: 0, type: '', openAccess: false, toYear: null })).toBe(
      '/results?q=graph+neural+networks+for+molecules',
    )
  })

  it('turns open access on only for oa=1', () => {
    expect(searchFromParams(params('?q=x&oa=1')).openAccess).toBe(true)
    expect(searchFromParams(params('?q=x&oa=true')).openAccess).toBe(false)
    expect(searchFromParams(params('?q=x')).openAccess).toBe(false)
  })

  it('keeps an unknown type as given', () => {
    expect(searchFromParams(params('?q=x&type=dataset')).type).toBe('dataset')
  })
})

describe('hasFilters', () => {
  it('is true when any filter is set', () => {
    const none: Search = { ...full, fromYear: null, toYear: null, minCitations: null, type: '', openAccess: false }
    expect(hasFilters(none)).toBe(false)
    expect(hasFilters({ ...none, openAccess: true })).toBe(true)
    expect(hasFilters({ ...none, toYear: 2020 })).toBe(true)
  })
})

describe('pipelineOptions', () => {
  it('sends 20 results and only the filters that are set', () => {
    expect(pipelineOptions(full)).toEqual({
      max_results: 20,
      from_year: 2019,
      to_year: 2024,
      min_citations: 50,
      publication_types: ['journal-article'],
      open_access_only: true,
    })
    expect(
      pipelineOptions({ ...full, fromYear: null, toYear: null, minCitations: null, type: '', openAccess: false }),
    ).toEqual({ max_results: 20 })
  })
})

describe('saved agent answers (run)', () => {
  it('adds run to an agent search only', () => {
    expect(resultsUrl({ query: 'llm agents', mode: 'agent', run: 7 })).toBe('/results?q=llm+agents&mode=agent&run=7')
    expect(resultsUrl({ query: 'llm agents', mode: 'search', run: 7 })).toBe('/results?q=llm+agents')
    expect(resultsUrl({ query: 'llm agents', mode: 'agent', run: null })).toBe('/results?q=llm+agents&mode=agent')
  })

  it('reads run from an agent URL, and calls anything but an id invalid', () => {
    expect(runFromParams(params('q=x&mode=agent&run=42'))).toBe(42)
    expect(runFromParams(params('q=x&mode=agent'))).toBeNull()
    expect(runFromParams(params('q=x&run=42'))).toBeNull()
    for (const bad of ['0', '-1', 'abc', '1.5', '', '1e3', '99999999999999999999']) {
      expect(runFromParams(params(`q=x&mode=agent&run=${encodeURIComponent(bad)}`))).toBe('invalid')
    }
  })
})

describe('searchFromHistory', () => {
  it('keeps a pipeline search\'s filters', () => {
    const entry = historyEntry(1, 'graph neural networks', {
      filters: { from_year: 2019, to_year: 2024, min_citations: 50, publication_types: ['review'], open_access_only: true },
    })
    const search = searchFromHistory(entry)
    expect(search).toEqual({
      query: 'graph neural networks',
      mode: 'search',
      fromYear: 2019,
      toYear: 2024,
      minCitations: 50,
      type: 'review',
      openAccess: true,
      run: null,
    })
    expect(resultsUrl(search)).toBe('/results?q=graph+neural+networks&from=2019&to=2024&minc=50&type=review&oa=1')
  })

  it("opens an agent search's saved answer, when it has one", () => {
    const withRun = historyEntry(2, 'who works on RAG?', { mode: 'agent', agent_run_id: 9 })
    expect(resultsUrl(searchFromHistory(withRun))).toBe('/results?q=who+works+on+RAG%3F&mode=agent&run=9')
    const without = historyEntry(3, 'who works on RAG?', { mode: 'agent', agent_run_id: null })
    expect(resultsUrl(searchFromHistory(without))).toBe('/results?q=who+works+on+RAG%3F&mode=agent')
  })

  it('ignores filters of the wrong type', () => {
    const entry = historyEntry(4, 'x', { filters: { from_year: 'soon', publication_types: 'review' } as never })
    expect(searchFromHistory(entry)).toMatchObject({ fromYear: null, type: '' })
  })
})

describe('filterChips', () => {
  it('describes the filters a history entry kept', () => {
    expect(filterChips({})).toEqual([])
    expect(
      filterChips({ from_year: 2019, to_year: 2024, min_citations: 1500, publication_types: ['review', 'thesis'], open_access_only: true }),
    ).toEqual(['2019–2024', '≥ 1,500 citations', 'Review', 'thesis', 'Open access'])
    expect(filterChips({ from_year: 2019 })).toEqual(['From 2019'])
    expect(filterChips({ to_year: 2024 })).toEqual(['Until 2024'])
  })
})
