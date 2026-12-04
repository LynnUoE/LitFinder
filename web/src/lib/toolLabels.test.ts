import { describe, expect, it } from 'vitest'
import { describeToolCall } from './toolLabels'

describe('describeToolCall', () => {
  it('labels a paper search with its years and order', () => {
    expect(
      describeToolCall('search_papers', {
        query: 'speculative decoding',
        from_year: 2020,
        to_year: 2024,
        min_citations: null,
        sort: 'citations',
        limit: 10,
      }),
    ).toEqual({ icon: 'fas fa-magnifying-glass', label: 'Search papers "speculative decoding"', detail: '2020–2024 · most cited' })
  })

  it.each([
    [{ from_year: 2022, to_year: null, sort: 'recent' }, 'since 2022 · newest'],
    [{ from_year: null, to_year: '2019', sort: 'relevance' }, 'until 2019'],
    [{ from_year: 2021, to_year: 2021 }, '2021'],
    [{ sort: 'relevance' }, null],
    [{ sort: 'constructor', from_year: 'soon' }, null],
  ])('describes the search options %j as %j', (options, detail) => {
    expect(describeToolCall('search_papers', { query: 'q', ...options }).detail).toBe(detail)
  })

  it('labels the other tools', () => {
    expect(describeToolCall('get_paper', { paper_id: 'W4318588710' })).toEqual({
      icon: 'far fa-file-lines',
      label: 'Read paper W4318588710',
      detail: null,
    })
    expect(describeToolCall('search_authors', { name: 'Yaniv Leviathan', limit: 5 })).toMatchObject({
      icon: 'fas fa-user-graduate',
      label: 'Find researchers "Yaniv Leviathan"',
    })
    expect(describeToolCall('get_author_papers', { author_id: 'A5023888391', sort: 'citations' })).toMatchObject({
      icon: 'fas fa-list',
      label: 'List papers by A5023888391',
    })
    expect(describeToolCall('summon_reviewer', { x: 1 })).toEqual({
      icon: 'fas fa-screwdriver-wrench',
      label: 'summon_reviewer',
      detail: null,
    })
  })

  it('still labels a call whose arguments were not valid JSON', () => {
    expect(describeToolCall('get_author_papers', '{"author_id": "A50112')).toMatchObject({
      icon: 'fas fa-list',
      label: "List a researcher's papers",
    })
    expect(describeToolCall('search_papers', '{"query": ').label).toBe('Search papers')
    expect(describeToolCall('search_papers', { query: '   ' }).label).toBe('Search papers')
  })
})
