import { describe, expect, it } from 'vitest'
import { hasFilters, pipelineOptions, resultsUrl, searchFromParams, type Search } from './searchParams'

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
