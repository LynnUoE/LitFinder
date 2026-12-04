/**
 * Formatting helpers shared by every page: titles, authors, numbers, citations, BibTeX and safe links.
 */
import type { Paper } from '../api/types'

export const TYPE_LABELS: Record<string, string> = {
  'journal-article': 'Journal article',
  'conference-paper': 'Conference paper',
  review: 'Review',
  'book-chapter': 'Book chapter',
  preprint: 'Preprint',
}

/** The type's label, only for the publication types LitFinder knows */
export function typeLabel(type: string | null | undefined): string | null {
  return type && Object.hasOwn(TYPE_LABELS, type) ? TYPE_LABELS[type] : null
}

/**
 * OpenAlex titles sometimes contain markup (<i>, <sub>) or a literal "\n"; show plain text.
 * DOMParser builds an inert document: nothing in it loads or runs.
 */
export function cleanTitle(title: string | null | undefined): string {
  const html = String(title || 'Untitled').replace(/\\n/g, ' ')
  const text = new DOMParser().parseFromString(html, 'text/html').body.textContent || ''
  return text.replace(/\s+/g, ' ').trim() || 'Untitled'
}

export function formatNumber(n: number | null | undefined): string {
  return Number(n || 0).toLocaleString('en-US')
}

export function formatAuthors(authors: string[] | null | undefined, max = 3): string {
  if (!authors || authors.length === 0) return 'Unknown authors'
  return authors.length <= max ? authors.join(', ') : `${authors.slice(0, max).join(', ')} et al.`
}

/** The first four digits of the publication date, or '' */
export function yearOf(paper: { publication_date?: string | null }): string {
  const date = paper.publication_date || ''
  return /^\d{4}/.test(date) ? date.slice(0, 4) : ''
}

/** The URL itself if it is an absolute http(s) URL, else null: `javascript:` and `data:` never become links */
export function safeUrl(url: unknown): string | null {
  if (typeof url !== 'string' || !url.trim()) return null
  const trimmed = url.trim()
  try {
    const { protocol } = new URL(trimmed)
    return protocol === 'http:' || protocol === 'https:' ? trimmed : null
  } catch {
    return null  // Relative or malformed
  }
}

/** Best link for a paper: its DOI, else its URL, else its OpenAlex page */
export function paperUrl(paper: Pick<Paper, 'id' | 'doi' | 'url'>): string | null {
  const direct = safeUrl(paper.doi) ?? safeUrl(paper.url)
  if (direct) return direct
  return /^W\d+$/.test(paper.id || '') ? `https://openalex.org/${paper.id}` : null
}

type CitablePaper = Pick<Paper, 'title' | 'authors' | 'publication_date' | 'journal' | 'doi' | 'type'>

/** A plain-text reference in an APA-like style */
export function formatCitation(paper: CitablePaper): string {
  const authors = paper.authors || []
  const who = authors.length > 6 ? `${authors.slice(0, 6).join(', ')}, et al.` : authors.join(', ')
  const parts = [`${who || 'Unknown authors'} (${yearOf(paper) || 'n.d.'}).`, `${cleanTitle(paper.title)}.`]
  if (paper.journal) parts.push(`${paper.journal}.`)
  if (paper.doi) parts.push(paper.doi)
  return parts.join(' ')
}

/** A BibTeX entry; the key is surname + year + first long title word */
export function formatBibtex(paper: CitablePaper): string {
  const authors = paper.authors || []
  const lastName = (authors[0] || 'unknown').split(' ').at(-1) ?? ''
  const surname = lastName.toLowerCase().replace(/[^a-z]/g, '') || 'unknown'
  const firstWord = cleanTitle(paper.title).split(/\s+/).find((w) => w.length > 3) || 'paper'
  const key = `${surname}${yearOf(paper)}${firstWord.toLowerCase().replace(/[^a-z]/g, '')}`
  const fields = (
    [
      ['title', `{${cleanTitle(paper.title)}}`],
      ['author', authors.join(' and ')],
      ['year', yearOf(paper)],
      [paper.type === 'conference-paper' ? 'booktitle' : 'journal', paper.journal],
      ['doi', (paper.doi || '').replace('https://doi.org/', '')],
    ] as [string, string | null][]
  ).filter(([, value]) => value)
  const entryType = paper.type === 'conference-paper' ? 'inproceedings' : 'article'
  return `@${entryType}{${key},\n${fields.map(([k, v]) => `  ${k} = {${v}}`).join(',\n')}\n}`
}

/** A tool call's arguments as `k="v", n=3`, leaving out empty ones */
export function describeArgs(args: unknown): string {
  if (!args || typeof args !== 'object') return String(args ?? '')
  return Object.entries(args)
    .filter(([, v]) => v !== null && v !== undefined)
    .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
    .join(', ')
}

/** "1 paper", "2 papers", "1,204 papers" */
export function plural(count: number, noun: string, pluralNoun = `${noun}s`): string {
  return `${formatNumber(count)} ${count === 1 ? noun : pluralNoun}`
}

const RELATIVE_UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 24 * 3600],
  ['month', 30 * 24 * 3600],
  ['week', 7 * 24 * 3600],
  ['day', 24 * 3600],
  ['hour', 3600],
  ['minute', 60],
]

/** "just now", "5 minutes ago", "yesterday", "3 weeks ago" for an ISO time */
export function relativeTime(iso: string, now: number = Date.now()): string {
  const time = Date.parse(iso)
  if (Number.isNaN(time)) return ''
  const seconds = Math.round((time - now) / 1000)
  if (Math.abs(seconds) < 60) return 'just now'
  const format = new Intl.RelativeTimeFormat('en', { numeric: 'auto' })
  const [unit, size] = RELATIVE_UNITS.find(([, length]) => Math.abs(seconds) >= length) ?? ['minute', 60]
  return format.format(Math.round(seconds / size), unit)
}
