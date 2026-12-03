import { describe, expect, it, vi } from 'vitest'
import type { Paper } from '../api/types'
import {
  cleanTitle,
  describeArgs,
  formatAuthors,
  formatBibtex,
  formatCitation,
  formatNumber,
  paperUrl,
  plural,
  relativeTime,
  safeUrl,
  typeLabel,
  yearOf,
} from './format'

// The expected strings were produced once by the multi-page app's formatting code, so the React
// app writes exactly the same citations and BibTeX.

type Citable = Pick<Paper, 'title' | 'authors' | 'publication_date' | 'journal' | 'doi' | 'type'>

const journal: Citable = {
  title: 'Deep learning',
  authors: ['Yann LeCun', 'Yoshua Bengio', 'Geoffrey Hinton'],
  publication_date: '2015-05-27',
  journal: 'Nature',
  doi: 'https://doi.org/10.1038/nature14539',
  type: 'journal-article',
}

const conference: Citable = {
  title: 'Deep Residual Learning for Image Recognition',
  authors: ['Kaiming He', 'Xiangyu Zhang', 'Shaoqing Ren', 'Jian Sun'],
  publication_date: '2016-06-01',
  journal: '2016 IEEE Conference on Computer Vision and Pattern Recognition (CVPR)',
  doi: 'https://doi.org/10.1109/cvpr.2016.90',
  type: 'conference-paper',
}

const missing: Citable = { title: null, authors: [], publication_date: null, journal: null, doi: null, type: null }

const manyAuthors: Citable = {
  title: '<i>CRISPR</i>-Cas9 base editing\\nin human <sub>cells</sub>',
  authors: ['José García-López', 'B Two', 'C Three', 'D Four', 'E Five', 'F Six', 'G Seven', 'H Eight'],
  publication_date: '2021',
  journal: 'Cell',
  doi: null,
  type: 'review',
}

describe('formatCitation', () => {
  it('formats a journal paper', () => {
    expect(formatCitation(journal)).toBe(
      'Yann LeCun, Yoshua Bengio, Geoffrey Hinton (2015). Deep learning. Nature. https://doi.org/10.1038/nature14539',
    )
  })

  it('formats a conference paper', () => {
    expect(formatCitation(conference)).toBe(
      'Kaiming He, Xiangyu Zhang, Shaoqing Ren, Jian Sun (2016). Deep Residual Learning for Image Recognition. ' +
        '2016 IEEE Conference on Computer Vision and Pattern Recognition (CVPR). https://doi.org/10.1109/cvpr.2016.90',
    )
  })

  it('fills in missing fields', () => {
    expect(formatCitation(missing)).toBe('Unknown authors (n.d.). Untitled.')
  })

  it('lists six authors, then "et al.", and cleans the title', () => {
    expect(formatCitation(manyAuthors)).toBe(
      'José García-López, B Two, C Three, D Four, E Five, F Six, et al. (2021). ' +
        'CRISPR-Cas9 base editing in human cells. Cell.',
    )
  })
})

describe('formatBibtex', () => {
  it('writes an @article for a journal paper', () => {
    expect(formatBibtex(journal)).toBe(
      [
        '@article{lecun2015deep,',
        '  title = {{Deep learning}},',
        '  author = {Yann LeCun and Yoshua Bengio and Geoffrey Hinton},',
        '  year = {2015},',
        '  journal = {Nature},',
        '  doi = {10.1038/nature14539}',
        '}',
      ].join('\n'),
    )
  })

  it('writes an @inproceedings with booktitle for a conference paper', () => {
    expect(formatBibtex(conference)).toBe(
      [
        '@inproceedings{he2016deep,',
        '  title = {{Deep Residual Learning for Image Recognition}},',
        '  author = {Kaiming He and Xiangyu Zhang and Shaoqing Ren and Jian Sun},',
        '  year = {2016},',
        '  booktitle = {2016 IEEE Conference on Computer Vision and Pattern Recognition (CVPR)},',
        '  doi = {10.1109/cvpr.2016.90}',
        '}',
      ].join('\n'),
    )
  })

  it('drops empty fields', () => {
    expect(formatBibtex(missing)).toBe('@article{unknownuntitled,\n  title = {{Untitled}}\n}')
  })

  it('keeps every author and builds the key from ASCII letters only', () => {
    expect(formatBibtex(manyAuthors)).toBe(
      [
        '@article{garcalpez2021crisprcas,',
        '  title = {{CRISPR-Cas9 base editing in human cells}},',
        '  author = {José García-López and B Two and C Three and D Four and E Five and F Six and G Seven and H Eight},',
        '  year = {2021},',
        '  journal = {Cell}',
        '}',
      ].join('\n'),
    )
  })
})

describe('cleanTitle', () => {
  it('strips tags and keeps their text', () => {
    expect(cleanTitle('<i>E. coli</i> growth at <sub>37</sub> °C')).toBe('E. coli growth at 37 °C')
  })

  it('turns a literal \\n into a space and collapses whitespace', () => {
    expect(cleanTitle('First line\\nsecond   line')).toBe('First line second line')
  })

  it('decodes entities as text, never as markup', () => {
    expect(cleanTitle('Fish &amp; chips &lt;3')).toBe('Fish & chips <3')
  })

  it('falls back to "Untitled"', () => {
    expect(cleanTitle('')).toBe('Untitled')
    expect(cleanTitle(null)).toBe('Untitled')
    expect(cleanTitle('<b> </b>')).toBe('Untitled')
  })

  it('parses markup in an inert document, never the live one', () => {
    // jsdom loads no images, so an onerror would never fire here; check where the markup is parsed instead
    const parse = vi.spyOn(DOMParser.prototype, 'parseFromString')
    expect(cleanTitle('<img src=x onerror="window.pwned=1">Safe')).toBe('Safe')
    expect(parse).toHaveBeenCalledWith('<img src=x onerror="window.pwned=1">Safe', 'text/html')
    expect(document.querySelector('img')).toBeNull()
  })
})

describe('formatAuthors', () => {
  it('says "Unknown authors" for none', () => {
    expect(formatAuthors([])).toBe('Unknown authors')
    expect(formatAuthors(null)).toBe('Unknown authors')
  })

  it('lists up to the maximum, then "et al."', () => {
    expect(formatAuthors(['A', 'B', 'C'])).toBe('A, B, C')
    expect(formatAuthors(['A', 'B', 'C', 'D'])).toBe('A, B, C et al.')
    const thirteen = Array.from({ length: 13 }, (_, i) => `Author ${i + 1}`)
    expect(formatAuthors(thirteen, 12)).toBe(
      'Author 1, Author 2, Author 3, Author 4, Author 5, Author 6, Author 7, Author 8, Author 9, ' +
        'Author 10, Author 11, Author 12 et al.',
    )
  })
})

describe('yearOf', () => {
  it('takes the first four digits of the date', () => {
    expect(yearOf({ publication_date: '2015-05-27' })).toBe('2015')
    expect(yearOf({ publication_date: '2021' })).toBe('2021')
  })

  it("returns '' without a usable date", () => {
    expect(yearOf({ publication_date: null })).toBe('')
    expect(yearOf({})).toBe('')
    expect(yearOf({ publication_date: 'May 2015' })).toBe('')
  })
})

describe('formatNumber and typeLabel', () => {
  it('groups thousands as in en-US', () => {
    expect(formatNumber(61234)).toBe('61,234')
    expect(formatNumber(null)).toBe('0')
  })

  it('labels only known publication types', () => {
    expect(typeLabel('conference-paper')).toBe('Conference paper')
    expect(typeLabel('dataset')).toBeNull()
    expect(typeLabel('constructor')).toBeNull()
    expect(typeLabel(null)).toBeNull()
  })
})

describe('safeUrl', () => {
  it('allows absolute http and https URLs', () => {
    expect(safeUrl('https://doi.org/10.1038/nature14539')).toBe('https://doi.org/10.1038/nature14539')
    expect(safeUrl('http://example.org/paper.pdf')).toBe('http://example.org/paper.pdf')
    expect(safeUrl('  https://openalex.org/W1  ')).toBe('https://openalex.org/W1')
  })

  it('rejects javascript:, data: and relative URLs', () => {
    expect(safeUrl('javascript:alert(1)')).toBeNull()
    expect(safeUrl(' JavaScript:alert(1)')).toBeNull()
    expect(safeUrl('data:text/html,<script>alert(1)</script>')).toBeNull()
    expect(safeUrl('/paper?id=W1')).toBeNull()
    expect(safeUrl('10.1038/nature14539')).toBeNull()
    expect(safeUrl('')).toBeNull()
    expect(safeUrl(null)).toBeNull()
    expect(safeUrl(42)).toBeNull()
  })
})

describe('paperUrl', () => {
  it('prefers the DOI, then the URL, then the OpenAlex page', () => {
    expect(paperUrl({ id: 'W1', doi: 'https://doi.org/10.1/x', url: 'https://example.org/x' })).toBe(
      'https://doi.org/10.1/x',
    )
    expect(paperUrl({ id: 'W1', doi: null, url: 'https://example.org/x' })).toBe('https://example.org/x')
    expect(paperUrl({ id: 'W123', doi: null, url: null })).toBe('https://openalex.org/W123')
  })

  it('skips unsafe links and returns null when nothing is left', () => {
    expect(paperUrl({ id: 'W123', doi: 'javascript:alert(1)', url: null })).toBe('https://openalex.org/W123')
    expect(paperUrl({ id: 'https://doi.org/10.1/x', doi: 'javascript:alert(1)', url: null })).toBeNull()
    expect(paperUrl({ id: '', doi: null, url: null })).toBeNull()
  })
})

describe('describeArgs', () => {
  it('writes key=JSON pairs and leaves out null and undefined', () => {
    expect(
      describeArgs({ query: 'graph "neural" nets', from_year: 2020, to_year: null, sort: undefined, types: ['review'] }),
    ).toBe('query="graph \\"neural\\" nets", from_year=2020, types=["review"]')
  })

  it('shows a non-object as text', () => {
    expect(describeArgs('{"broken')).toBe('{"broken')
    expect(describeArgs(null)).toBe('')
    expect(describeArgs({})).toBe('')
  })
})

describe('plural', () => {
  it('is singular only for one', () => {
    expect(plural(1, 'paper')).toBe('1 paper')
    expect(plural(0, 'paper')).toBe('0 papers')
    expect(plural(2, 'tool call')).toBe('2 tool calls')
    expect(plural(1, 'LLM call')).toBe('1 LLM call')
    expect(plural(1204, 'paper')).toBe('1,204 papers')
    expect(plural(2, 'analysis', 'analyses')).toBe('2 analyses')
  })
})

describe('relativeTime', () => {
  const now = Date.parse('2026-12-03T12:00:00Z')

  it('describes recent and older times', () => {
    expect(relativeTime('2026-12-03T11:59:30Z', now)).toBe('just now')
    expect(relativeTime('2026-12-03T11:55:00Z', now)).toBe('5 minutes ago')
    expect(relativeTime('2026-12-03T09:00:00Z', now)).toBe('3 hours ago')
    expect(relativeTime('2026-12-02T12:00:00Z', now)).toBe('yesterday')
    expect(relativeTime('2026-11-12T12:00:00Z', now)).toBe('3 weeks ago')
  })

  it("returns '' for an invalid time", () => {
    expect(relativeTime('not a date', now)).toBe('')
  })
})
