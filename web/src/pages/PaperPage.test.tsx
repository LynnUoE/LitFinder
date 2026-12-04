import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Paper, PublicationResult } from '../api/types'
import { formatBibtex } from '../lib/format'
import { STORAGE_KEYS } from '../lib/storage'
import { setCsrfToken } from '../api/client'
import {
  agentResult,
  analysisResult,
  meGithub,
  publicationResult,
  savedIdsOf,
  savedPaper,
  searchResult,
} from '../test/fixtures'
import { json, mockApi, type MockHandler } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { PaperRoute } from './PaperPage'

const ATTENTION = 'W2963403868'
const LSTM = 'W2130942839'
const attention = publicationResult.publication
const pageOf = (id: string) => `/paper?id=${encodeURIComponent(id)}`

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const h1 = () => screen.queryByRole('heading', { level: 1 })
const references = () => screen.getByRole('heading', { name: 'Key references' }).parentElement as HTMLElement
const notesPanel = () => document.getElementById('analysis-panel') as HTMLElement
const toast = () => screen.getByRole('status')
const publicationCalls = (calls: { method: string; path: string }[], id: string) =>
  calls.filter((call) => call.path === `/api/publication/${id}`)

/** Papers seen in results this session, as the results page stores them */
function seeInResults(...papers: Paper[]) {
  sessionStorage.setItem(STORAGE_KEYS.seen, JSON.stringify(Object.fromEntries(papers.map((p) => [p.id, p]))))
}

const fourteenAuthors = Array.from({ length: 14 }, (_, i) => `Author ${i + 1}`)

describe('PaperPage: loading the paper', () => {
  it('shows a skeleton, then the full record with its topics and references', async () => {
    const response = deferred<Response>()
    const { calls } = mockApi({ 'GET /api/publication/:id': () => response.promise })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
    expect(document.querySelector('#page .skeleton')).toBeInTheDocument()
    expect(document.title).toBe('Paper · LitFinder')

    response.resolve(json(publicationResult))
    await waitFor(() => expect(h1()).toHaveTextContent('Attention Is All You Need'))
    await waitFor(() => expect(document.title).toBe('Attention Is All You Need · LitFinder'))
    expect(publicationCalls(calls, ATTENTION)).toHaveLength(1)

    expect(document.getElementById('pub-authors')).toHaveTextContent(
      'Ashish Vaswani, Noam Shazeer, Niki Parmar, Jakob Uszkoreit, Llion Jones',
    )
    expect(document.querySelector('.pub-venue')?.textContent).toBe(
      'Advances in Neural Information Processing Systems · 2017-06-12 · Conference paper',
    )
    expect([...document.querySelectorAll('.stat')].map((s) => s.textContent)).toEqual([
      '61,234Citations',
      '2017Year',
      'YesOpen access',
    ])
    expect(screen.getByRole('link', { name: 'Read the paper' })).toHaveAttribute(
      'href',
      'https://doi.org/10.48550/arxiv.1706.03762',
    )
    expect(screen.getByRole('heading', { name: 'Topics' }).parentElement).toHaveTextContent(
      'Natural Language Processing TechniquesTopic Modeling',
    )
    const links = within(references()).getAllByRole('link')
    expect(links.map((link) => link.textContent)).toEqual([
      'Long Short-Term Memory',
      'Neural Machine Translation by Jointly Learning to Align and Translate',
      'Sequence to Sequence Learning with Neural Networks',
    ])
    expect(links[0]).toHaveAttribute('href', `/paper?id=${LSTM}`)
    expect(references().querySelector('.meta')?.textContent).toBe('Sepp Hochreiter, Jürgen Schmidhuber · 1997 · 90,211 citations')
  })

  it('renders at once from the papers seen in results, keeping the agent reason', async () => {
    const seen = { ...agentResult.results[1], rank: 2 }
    seeInResults(seen)
    const response = deferred<Response>()
    mockApi({ 'GET /api/publication/:id': () => response.promise })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })

    // Before the request returns: the snapshot, without topics, and references loading
    expect(h1()).toHaveTextContent('Attention Is All You Need')
    expect(screen.queryByRole('heading', { name: 'Topics' })).not.toBeInTheDocument()
    expect(references()).toHaveTextContent('Loading…')
    expect(screen.getByText(/Why the agent picked it:/).parentElement).toHaveTextContent(
      'Why the agent picked it: The Transformer architecture that speculative decoding accelerates.',
    )

    response.resolve(json(publicationResult))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Topics' })).toBeInTheDocument())
    expect(within(references()).getAllByRole('link')).toHaveLength(3)
    expect(screen.getByText(/Why the agent picked it:/)).toBeInTheDocument()
  })

  it('renders at once from router state (a saved paper link)', () => {
    const saved = { ...searchResult.results[0], saved_at: '2026-12-01T10:00:00.000Z' }
    mockApi({ 'GET /api/publication/:id': () => new Promise<Response>(() => {}) })
    renderPage(<PaperRoute />, { route: pageOf(saved.id), state: { paper: saved } })
    expect(h1()).toHaveTextContent('Fast Inference from Transformers via Speculative Decoding')
  })

  it("keeps the agent's reason seen in results when opened from a saved paper", async () => {
    // A saved snapshot has no agent_reason; this session's agent answer had one
    const { agent_reason: reason, ...saved } = { ...agentResult.results[1], saved_at: '2026-12-01T10:00:00.000Z' }
    seeInResults({ ...agentResult.results[1], rank: 2 })
    const details = deferred<Response>()
    mockApi({ 'GET /api/publication/:id': () => details.promise })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION), state: { paper: saved } })
    expect(screen.getByText(/Why the agent picked it:/).parentElement).toHaveTextContent(`Why the agent picked it: ${reason}`)

    details.resolve(json(publicationResult))
    await waitFor(() => expect(screen.getByRole('heading', { name: 'Topics' })).toBeInTheDocument())
    expect(screen.getByText(/Why the agent picked it:/).parentElement).toHaveTextContent(`Why the agent picked it: ${reason}`)
  })

  it('renders at once from the papers saved in this browser', () => {
    const saved = { ...searchResult.results[0], saved_at: '2026-12-01T10:00:00.000Z' }
    mockApi({ 'GET /api/publication/:id': () => new Promise<Response>(() => {}) })
    renderPage(<PaperRoute />, { route: pageOf(saved.id), savedLocal: [saved] })
    expect(h1()).toHaveTextContent('Fast Inference from Transformers via Speculative Decoding')
  })

  it('ignores router state for another paper', () => {
    mockApi({ 'GET /api/publication/:id': () => new Promise<Response>(() => {}) })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION), state: { paper: searchResult.results[0] } })
    expect(h1()).not.toBeInTheDocument()
    expect(document.querySelector('#page .skeleton')).toBeInTheDocument()
  })

  it('keeps the snapshot when the details fail, with "Couldn\'t load references."', async () => {
    seeInResults(attention)
    mockApi({ 'GET /api/publication/:id': () => json({ status: 'error', message: 'Publication not found' }, 404) })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
    await waitFor(() => expect(references()).toHaveTextContent("Couldn't load references."))
    expect(h1()).toHaveTextContent('Attention Is All You Need')
  })

  it("says it couldn't load the paper when there is no snapshot", async () => {
    mockApi({ 'GET /api/publication/:id': () => json({ status: 'error', message: 'Publication not found' }, 404) })
    renderPage(<PaperRoute />, { route: pageOf('W1') })
    const title = await screen.findByRole('heading', { name: "Couldn't load this paper" })
    expect(title.closest('.state')).toHaveClass('error')
    expect(screen.getByText('Publication not found')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'New search' })).toHaveAttribute('href', '/')
  })

  it('asks for a paper when the URL has no id', () => {
    const { calls } = mockApi({})
    renderPage(<PaperRoute />, { route: '/paper' })
    expect(screen.getByRole('heading', { name: 'No paper selected' })).toBeInTheDocument()
    expect(screen.getByText('Open a paper from your search results or saved list.')).toBeInTheDocument()
    expect(calls).toHaveLength(0)
  })

  it('says when references failed or OpenAlex lists none', async () => {
    const failed: PublicationResult = { ...publicationResult, references: null }
    const none: PublicationResult = { ...publicationResult, publication: { ...attention, id: 'W2' }, references: [] }
    mockApi({ 'GET /api/publication/:id': ({ params }) => json(params.id === 'W2' ? none : failed) })
    const first = renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
    await waitFor(() => expect(references()).toHaveTextContent("Couldn't load references."))
    first.unmount()
    renderPage(<PaperRoute />, { route: pageOf('W2') })
    await waitFor(() => expect(references()).toHaveTextContent('OpenAlex lists no references for this paper.'))
  })

  it('says when there is no abstract, and then reading notes need one', async () => {
    const result: PublicationResult = { ...publicationResult, publication: { ...attention, abstract: null, doi: null, url: null } }
    mockApi({ 'GET /api/publication/:id': () => json(result) })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
    await waitFor(() => expect(h1()).toBeInTheDocument())
    expect(screen.getByText(/OpenAlex has no abstract for this paper/)).toBeInTheDocument()
    const generate = screen.getByRole('button', { name: 'Generate reading notes' })
    expect(generate).toBeDisabled()
    expect(generate).toHaveAttribute('title', 'Needs an abstract')
    // No DOI or URL, but an OpenAlex ID: the paper's OpenAlex page
    expect(screen.getByRole('link', { name: 'Read the paper' })).toHaveAttribute('href', `https://openalex.org/${ATTENTION}`)
  })

  it('shows the first 12 authors, and all of them on request', async () => {
    const result: PublicationResult = { ...publicationResult, publication: { ...attention, authors: fourteenAuthors } }
    mockApi({ 'GET /api/publication/:id': () => json(result) })
    const { user } = renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
    await waitFor(() => expect(h1()).toBeInTheDocument())
    const authors = document.getElementById('pub-authors') as HTMLElement
    expect(authors).toHaveTextContent(/^Author 1, Author 2, .*, Author 12 et al\. Show all 14$/)
    await user.click(screen.getByRole('button', { name: 'Show all 14' }))
    expect(document.getElementById('pub-authors')?.textContent).toBe(fourteenAuthors.join(', '))
  })
})

describe('PaperPage: actions', () => {
  it('saves the paper and copies its BibTeX', async () => {
    mockApi({ 'GET /api/publication/:id': () => json(publicationResult) })
    const { user } = renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
    await waitFor(() => expect(h1()).toBeInTheDocument())

    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toHaveAttribute('aria-pressed', 'false')
    await user.click(save)
    expect(toast()).toHaveTextContent('Saved')
    expect(screen.getByRole('button', { name: 'Saved' })).toHaveAttribute('aria-pressed', 'true')
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.saved) ?? '[]')[0]).toMatchObject({ id: ATTENTION })

    await user.click(screen.getByRole('button', { name: 'BibTeX' }))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(formatBibtex(attention))
    expect(toast()).toHaveTextContent('BibTeX copied')

    await user.click(screen.getByRole('button', { name: 'Copy citation' }))
    expect(toast()).toHaveTextContent('Citation copied')
  })

  it('reports a failed copy', async () => {
    mockApi({ 'GET /api/publication/:id': () => json(publicationResult) })
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
    const execCommand = document.execCommand
    document.execCommand = vi.fn(() => false)
    try {
      const { user } = renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
      await waitFor(() => expect(h1()).toBeInTheDocument())
      await user.click(screen.getByRole('button', { name: 'BibTeX' }))
      expect(toast()).toHaveTextContent("Couldn't copy to the clipboard")
    } finally {
      document.execCommand = execCommand
    }
  })

  it('generates reading notes, with Try again after a failure', async () => {
    let fail = true
    const { calls } = mockApi({
      'GET /api/publication/:id': () => json(publicationResult),
      'GET /api/publication/:id/analyze': () =>
        fail ? json({ status: 'error', message: 'The LLM provider timed out' }, 502) : json(analysisResult),
    })
    const { user } = renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
    await waitFor(() => expect(h1()).toBeInTheDocument())
    expect(notesPanel()).toHaveTextContent('It takes a few seconds and uses one LLM call.')

    await user.click(screen.getByRole('button', { name: 'Generate reading notes' }))
    await waitFor(() => expect(notesPanel().querySelector('.form-error')).toHaveTextContent('The LLM provider timed out'))
    fail = false
    await user.click(screen.getByRole('button', { name: 'Try again' }))

    await waitFor(() => expect(notesPanel().querySelector('.analysis-grid')).toBeInTheDocument())
    expect([...notesPanel().querySelectorAll('h3')].map((h) => h.textContent)).toEqual([
      'Key findings',
      'Methods',
      'Applications',
      'Limitations and open questions',
      'When to cite it',
    ])
    expect(notesPanel()).toHaveTextContent('Cite it as the origin of the Transformer architecture.')
    expect(notesPanel()).toHaveTextContent('Generated from the abstract; check the paper before relying on it.')
    expect(notesPanel().querySelector('.form-error')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /reading notes|Try again/ })).not.toBeInTheDocument()
    expect(calls.filter((call) => call.path.endsWith('/analyze'))).toHaveLength(2)
  })

  it('shows reading notes whose "When to cite it" is not text, without it', async () => {
    const odd = { ...analysisResult, analysis: { ...analysisResult.analysis, citation_context: { when: 'x', how: 'y' } } }
    mockApi({
      'GET /api/publication/:id': () => json(publicationResult),
      'GET /api/publication/:id/analyze': () => json(odd),
    })
    const { user } = renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
    await waitFor(() => expect(h1()).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Generate reading notes' }))
    await waitFor(() => expect(notesPanel().querySelector('.analysis-grid')).toBeInTheDocument())
    expect(screen.getByRole('heading', { name: 'Key findings' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: 'When to cite it' })).not.toBeInTheDocument()
    expect(h1()).toHaveTextContent('Attention Is All You Need')
  })

  it('keeps reading notes made during the instant render when the full record arrives', async () => {
    seeInResults(attention)
    const details = deferred<Response>()
    mockApi({
      'GET /api/publication/:id': () => details.promise,
      'GET /api/publication/:id/analyze': () => json(analysisResult),
    })
    const { user } = renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
    expect(references()).toHaveTextContent('Loading…')
    await user.click(screen.getByRole('button', { name: 'Generate reading notes' }))
    await waitFor(() => expect(notesPanel().querySelector('.analysis-grid')).toBeInTheDocument())

    details.resolve(json(publicationResult))
    await waitFor(() => expect(within(references()).getAllByRole('link')).toHaveLength(3))
    expect(notesPanel().querySelector('.analysis-grid')).toBeInTheDocument()
  })

  it('starts clean when a Key reference is opened: no notes, no expanded authors, one request', async () => {
    const withAuthors: PublicationResult = { ...publicationResult, publication: { ...attention, authors: fourteenAuthors } }
    const lstm: PublicationResult = {
      ...publicationResult,
      // More than 12 authors too, so an author list expanded on the last paper would show
      publication: {
        ...attention,
        id: LSTM,
        title: 'Long Short-Term Memory',
        authors: Array.from({ length: 13 }, (_, i) => `Writer ${i + 1}`),
        topic_matches: {},
      },
      references: [],
    }
    const details: MockHandler = ({ params }) => json(params.id === LSTM ? lstm : withAuthors)
    const { calls } = mockApi({
      'GET /api/publication/:id': details,
      'GET /api/publication/:id/analyze': () => json(analysisResult),
    })
    const { user, location } = renderPage(<PaperRoute />, { route: pageOf(ATTENTION), state: { from: 'results' } })
    await waitFor(() => expect(h1()).toHaveTextContent('Attention Is All You Need'))
    await user.click(screen.getByRole('button', { name: 'Show all 14' }))
    await user.click(screen.getByRole('button', { name: 'Generate reading notes' }))
    await waitFor(() => expect(notesPanel().querySelector('.analysis-grid')).toBeInTheDocument())

    await user.click(within(references()).getByRole('link', { name: 'Long Short-Term Memory' }))
    expect(`${location().pathname}${location().search}`).toBe(`/paper?id=${LSTM}`)
    // Key references pass no router state
    expect(location().state).toBeNull()
    await waitFor(() => expect(h1()).toHaveTextContent('Long Short-Term Memory'))
    expect(notesPanel().querySelector('.analysis-grid')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Generate reading notes' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Show all 13' })).toBeInTheDocument()
    expect(document.getElementById('pub-authors')).not.toHaveTextContent('Writer 13')
    expect(screen.getByRole('link', { name: 'Back' })).toHaveAttribute('href', '/')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(publicationCalls(calls, LSTM)).toHaveLength(1)
    expect(publicationCalls(calls, ATTENTION)).toHaveLength(1)
  })
})

describe('PaperPage: the back link', () => {
  it('goes back to the results only when the visitor came from them', async () => {
    mockApi({ 'GET /api/publication/:id': () => json(publicationResult) })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION), state: { from: 'results' } })
    expect(screen.getByRole('link', { name: 'Back to results' })).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Back' })).not.toBeInTheDocument()
    await waitFor(() => expect(h1()).toBeInTheDocument())
  })

  it('is a plain link home otherwise', async () => {
    mockApi({ 'GET /api/publication/:id': () => json(publicationResult) })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION) })
    expect(screen.getByRole('link', { name: 'Back' })).toHaveAttribute('href', '/')
    expect(screen.queryByRole('link', { name: 'Back to results' })).not.toBeInTheDocument()
    await waitFor(() => expect(h1()).toBeInTheDocument())
  })
})

describe('PaperPage: signed in', () => {
  afterEach(() => setCsrfToken(null))
  const stored = savedPaper(attention, 5)

  it("renders a saved paper from the account's snapshot while the record loads (a new tab)", async () => {
    const details = deferred<Response>()
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf(stored)),
      'GET /api/saved/:id': () => json({ status: 'success', saved: stored }),
      'GET /api/publication/:id': () => details.promise,
    })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION), me: meGithub })
    await waitFor(() => expect(h1()).toHaveTextContent('Attention Is All You Need'))
    expect(within(references()).getByText('Loading…')).toBeInTheDocument()
    expect(calls.find((c) => c.path === '/api/saved/5')?.method).toBe('GET')
    expect(screen.getByRole('button', { name: 'Saved' })).toHaveAttribute('aria-pressed', 'true')

    details.resolve(json(publicationResult))
    await waitFor(() => expect(within(references()).getAllByRole('link').length).toBeGreaterThan(0))
  })

  it("falls back to the account's snapshot when the record can't be loaded", async () => {
    mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf(stored)),
      'GET /api/saved/:id': async () => {
        // Arrives after the record has failed
        await new Promise((resolve) => setTimeout(resolve, 20))
        return json({ status: 'success', saved: stored })
      },
      'GET /api/publication/:id': () => json({ status: 'error', message: 'OpenAlex is unavailable' }, 502),
    })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION), me: meGithub })
    expect(await screen.findByRole('heading', { name: "Couldn't load this paper" })).toBeInTheDocument()
    await waitFor(() => expect(h1()).toHaveTextContent('Attention Is All You Need'))
    expect(within(references()).getByText("Couldn't load references.")).toBeInTheDocument()
    expect(document.querySelector('.pub-abstract')).toHaveTextContent(/^The dominant sequence transduction models/)
  })

  it('asks the account for nothing when the paper is not saved', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'GET /api/publication/:id': () => json({ status: 'error', message: 'No publication found' }, 404),
    })
    renderPage(<PaperRoute />, { route: pageOf(ATTENTION), me: meGithub })
    expect(await screen.findByRole('heading', { name: "Couldn't load this paper" })).toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls.map((c) => c.path).sort()).toEqual(['/api/publication/W2963403868', '/api/saved/ids'])
  })
})
