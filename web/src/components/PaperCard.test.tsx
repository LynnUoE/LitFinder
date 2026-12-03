import { act, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Paper } from '../api/types'
import { formatCitation } from '../lib/format'
import { STORAGE_KEYS } from '../lib/storage'
import { setCsrfToken } from '../api/client'
import { agentResult, collection, meGithub, meSignedOut, savedIdsOf, savedPaper, searchResult } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { PaperCard } from './PaperCard'

// searchResult: speculative decoding (no DOI), Medusa (no abstract), Attention Is All You Need
const [speculative, medusa, attention] = searchResult.results
const reasoned = agentResult.results[0]

const card = () => screen.getByRole('article')
const toast = () => screen.getByRole('status')
const saveToggle = () => screen.queryByRole('button', { name: /^(Save for later|Remove from saved)$/ })
const storedSaved = (): Paper[] => JSON.parse(localStorage.getItem(STORAGE_KEYS.saved) ?? '[]')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

describe('PaperCard', () => {
  it('shows the rank, title, byline and badges', () => {
    renderPage(<PaperCard paper={attention} rank={3} />)
    expect(card()).toHaveClass('paper')
    expect(card()).not.toHaveClass('no-rank')
    expect(screen.getByLabelText('Rank 3')).toHaveTextContent('3')
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('Attention Is All You Need')
    expect(card().querySelector('.paper-byline')).toHaveTextContent(
      'Ashish Vaswani, Noam Shazeer, Niki Parmar et al.Advances in Neural Information Processing Systems2017',
    )
    const badges = card().querySelector('.paper-badges') as HTMLElement
    expect(within(badges).getByText('Conference paper')).toHaveClass('badge-type')
    expect(badges).toHaveTextContent('61,234 citations')
    expect(within(badges).getByText('Open access')).toHaveClass('badge-oa')
  })

  it('has no rank badge without a rank, and no type or open-access badge when they do not apply', () => {
    renderPage(<PaperCard paper={{ ...speculative, type: 'dataset' }} />)
    expect(card()).toHaveClass('paper', 'no-rank')
    expect(screen.queryByLabelText(/^Rank/)).not.toBeInTheDocument()
    const badges = card().querySelector('.paper-badges') as HTMLElement
    expect(badges.children).toHaveLength(1)
    expect(badges).toHaveTextContent('412 citations')
  })

  it('offers the full abstract only when the clamp cuts it off', async () => {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(140)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(66)
    const { user } = renderPage(<PaperCard paper={attention} />)
    const toggle = screen.getByText('Show full abstract')
    await waitFor(() => expect(toggle).toBeVisible())
    const abstract = card().querySelector('.paper-abstract') as HTMLElement
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(toggle).toHaveAttribute('aria-controls', abstract.id)
    expect(abstract).toHaveClass('clamped')

    await user.click(toggle)
    expect(toggle).toHaveTextContent('Show less')
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    expect(abstract).not.toHaveClass('clamped')

    await user.click(toggle)
    expect(toggle).toHaveTextContent('Show full abstract')
    expect(abstract).toHaveClass('clamped')
  })

  it('measures and collapses the abstract afresh when the card is handed another paper', async () => {
    // Only the attention paper's abstract overflows the clamp
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.textContent === attention.abstract ? 140 : 40
    })
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(66)
    function Switcher() {
      const [paper, setPaper] = useState(attention)
      return (
        <>
          <button type="button" onClick={() => setPaper(speculative)}>
            Next paper
          </button>
          <PaperCard paper={paper} />
        </>
      )
    }
    const { user } = renderPage(<Switcher />)
    const toggle = screen.getByText('Show full abstract')
    await waitFor(() => expect(toggle).toBeVisible())
    await user.click(toggle)
    expect(toggle).toHaveTextContent('Show less')

    await user.click(screen.getByRole('button', { name: 'Next paper' }))
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(card().querySelector('.paper-abstract')).toHaveClass('clamped')
    expect(screen.queryByRole('button', { name: /Show (full abstract|less)/ })).not.toBeInTheDocument()
  })

  it('offers the full abstract once the card gets too narrow for it (a smaller window, a rotated phone)', async () => {
    const resized: (() => void)[] = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resized.push(callback)
        }
        observe() {}
        disconnect() {}
      },
    )
    let height = 40
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(() => height)
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(66)
    renderPage(<PaperCard paper={attention} />)
    await new Promise((resolve) => requestAnimationFrame(resolve))
    // It fits at first
    expect(screen.queryByRole('button', { name: 'Show full abstract' })).not.toBeInTheDocument()

    height = 140
    act(() => resized.forEach((callback) => callback()))
    expect(screen.getByRole('button', { name: 'Show full abstract' })).toBeVisible()
  })

  it('keeps the toggle hidden when the abstract fits, and says when there is none', async () => {
    renderPage(
      <>
        <PaperCard paper={attention} />
        <PaperCard paper={medusa} />
      </>,
    )
    await new Promise((resolve) => requestAnimationFrame(resolve))
    expect(screen.queryByRole('button', { name: 'Show full abstract' })).not.toBeInTheDocument()
    expect(screen.getByText('No abstract available in OpenAlex.')).toHaveClass('paper-abstract', 'missing')
  })

  it("shows the agent's reason", () => {
    renderPage(<PaperCard paper={reasoned} />)
    expect(card().querySelector('.paper-reason')).toHaveTextContent(
      "Why it's here: Introduces speculative decoding and proves the outputs are unchanged.",
    )
  })

  it('saves and removes the paper, with aria-pressed, a label and a toast', async () => {
    const { user } = renderPage(<PaperCard paper={reasoned} rank={1} />)
    const save = screen.getByRole('button', { name: 'Save for later' })
    expect(save).toHaveAttribute('aria-pressed', 'false')

    await user.click(save)
    expect(save).toHaveAttribute('aria-pressed', 'true')
    expect(save).toHaveAccessibleName('Remove from saved')
    expect(save).toHaveAttribute('title', 'Remove from saved')
    expect(toast()).toHaveTextContent('Saved')
    expect(toast()).toHaveClass('show')
    // The stored snapshot drops the search-specific fields and records when it was saved
    const [stored] = storedSaved()
    expect(stored.id).toBe(reasoned.id)
    expect(stored).not.toHaveProperty('agent_reason')
    expect(stored).not.toHaveProperty('relevance_score')
    expect(stored).not.toHaveProperty('topic_matches')
    expect(Date.parse(stored.saved_at ?? '')).not.toBeNaN()

    await user.click(save)
    expect(save).toHaveAttribute('aria-pressed', 'false')
    expect(save).toHaveAccessibleName('Save for later')
    expect(toast()).toHaveTextContent('Removed from saved')
    expect(storedSaved()).toEqual([])
  })

  it('shows a paper saved earlier as saved', () => {
    renderPage(<PaperCard paper={attention} />, { savedLocal: [{ ...attention, saved_at: '2026-12-01T10:00:00.000Z' }] })
    expect(screen.getByRole('button', { name: 'Remove from saved' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('links to the DOI, else the URL, else the OpenAlex page, and never to an unsafe URL', () => {
    const papers: Paper[] = [
      attention,
      { ...attention, id: 'W1', doi: 'javascript:alert(document.cookie)', url: 'https://example.org/paper' },
      { ...attention, id: 'W2', doi: 'javascript:alert(1)', url: 'data:text/html,<script>alert(1)</script>' },
      { ...attention, id: 'not-openalex', doi: 'JaVaScRiPt:alert(1)', url: null },
    ]
    const { container } = renderPage(
      <>
        {papers.map((paper) => (
          <PaperCard key={paper.id} paper={paper} />
        ))}
      </>,
    )
    const openLinks = screen.getAllByRole('link', { name: 'Open paper' })
    expect(openLinks.map((link) => link.getAttribute('href'))).toEqual([
      'https://doi.org/10.48550/arxiv.1706.03762',
      'https://example.org/paper',
      'https://openalex.org/W2',
    ])
    openLinks.forEach((link) => {
      expect(link).toHaveAttribute('target', '_blank')
      expect(link).toHaveAttribute('rel', 'noopener')
    })
    container.querySelectorAll('a').forEach((link) => {
      expect(link.getAttribute('href')).not.toMatch(/^\s*(javascript|data):/i)
    })
  })

  it('links the title and Details to the detail page, carrying the router state', async () => {
    const { user, location } = renderPage(<PaperCard paper={{ ...attention, id: 'https://doi.org/10.1/x y' }} linkState={{ from: 'results' }} />)
    const href = '/paper?id=https%3A%2F%2Fdoi.org%2F10.1%2Fx%20y'
    expect(screen.getByRole('link', { name: 'Attention Is All You Need' })).toHaveAttribute('href', href)
    await user.click(screen.getByRole('link', { name: 'Details' }))
    expect(location()).toMatchObject({ pathname: '/paper', search: '?id=https%3A%2F%2Fdoi.org%2F10.1%2Fx%20y', state: { from: 'results' } })
  })

  it('has no detail links for a paper without an id', () => {
    renderPage(<PaperCard paper={{ ...speculative, id: '' }} />)
    expect(screen.getByRole('heading', { level: 3 })).toHaveTextContent('Fast Inference from Transformers via Speculative Decoding')
    expect(screen.queryByRole('link', { name: /Fast Inference/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'Details' })).not.toBeInTheDocument()
  })

  it('copies the citation, and says so when the clipboard refuses', async () => {
    const { user } = renderPage(<PaperCard paper={attention} />)
    await user.click(screen.getByRole('button', { name: 'Copy citation' }))
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith(formatCitation(attention))
    expect(toast()).toHaveTextContent('Citation copied')

    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
    const execCommand = document.execCommand
    document.execCommand = vi.fn(() => false)
    try {
      await user.click(screen.getByRole('button', { name: 'Copy citation' }))
      expect(toast()).toHaveTextContent("Couldn't copy to the clipboard")
    } finally {
      document.execCommand = execCommand
    }
  })
})

describe('PaperCard with accounts', () => {
  const noId = { ...speculative, id: '' }

  it('has no save toggle for a paper without an id when signed in or signed out, since an account cannot keep it', () => {
    mockApi({ 'GET /api/saved/ids': () => json(savedIdsOf()) })
    const signedIn = renderPage(<PaperCard paper={noId} />, { me: meGithub })
    expect(saveToggle()).not.toBeInTheDocument()
    // Nor a collection picker
    expect(screen.queryByText('Collections')).not.toBeInTheDocument()
    signedIn.unmount()

    renderPage(<PaperCard paper={noId} />, { me: meSignedOut })
    expect(saveToggle()).not.toBeInTheDocument()
  })

  it('keeps the toggle for a paper without an id in this browser, as before', () => {
    renderPage(<PaperCard paper={noId} />)
    expect(saveToggle()).toBeInTheDocument()
  })

  it('shows the account\'s bookmark state and the collection picker when signed in', async () => {
    mockApi({ 'GET /api/saved/ids': () => json(savedIdsOf(savedPaper(attention, 3))) })
    renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(saveToggle()).toHaveAttribute('aria-pressed', 'true'))
    expect(screen.getByText('Collections', { selector: 'summary' })).toBeInTheDocument()
  })
})

describe('CollectionPicker', () => {
  afterEach(() => setCsrfToken(null))
  const summary = () => screen.getByText('Collections', { selector: 'summary' })

  it("ticks the paper's collections, and takes it out of one", async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf(savedPaper(attention, 3, [2]))),
      'GET /api/collections': () => json({ status: 'success', collections: [collection(1, 'Chapter 1'), collection(2, 'Chapter 2', 1)] }),
      'GET /api/saved/:id': () => json({ status: 'success', saved: savedPaper(attention, 3, [2]) }),
      'DELETE /api/collections/:id/papers/:savedId': () => json({ status: 'success' }),
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(saveToggle()).toHaveAttribute('aria-pressed', 'true'))
    await user.click(summary())
    expect(summary()).toHaveAttribute('aria-expanded', 'true')
    const second = await screen.findByRole('checkbox', { name: 'Chapter 2' })
    expect(second).toBeChecked()
    expect(screen.getByRole('checkbox', { name: 'Chapter 1' })).not.toBeChecked()

    await user.click(second)
    await waitFor(() => expect(second).not.toBeChecked())
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/collections/2/papers/3' })
    expect(toast()).toHaveTextContent('Removed from "Chapter 2"')
  })

  it('saves an unsaved paper first, then adds it to the collection', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'GET /api/collections': () => json({ status: 'success', collections: [collection(1, 'Chapter 1')] }),
      'POST /api/saved': () => json({ status: 'success', saved: savedPaper(attention, 8) }, 201),
      'PUT /api/collections/:id/papers/:savedId': () => json({ status: 'success' }),
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(calls).toHaveLength(1))
    await user.click(summary())
    await user.click(await screen.findByRole('checkbox', { name: 'Chapter 1' }))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Chapter 1' })).toBeChecked())
    expect(calls.map((c) => `${c.method} ${c.path}`).slice(-2)).toEqual(['POST /api/saved', 'PUT /api/collections/1/papers/8'])
    expect(saveToggle()).toHaveAttribute('aria-pressed', 'true')
    expect(toast()).toHaveTextContent('Saved and added to "Chapter 1"')
  })

  it('creates a collection and puts the paper in it', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf(savedPaper(attention, 3))),
      'GET /api/collections': () => json({ status: 'success', collections: [] }),
      'GET /api/saved/:id': () => json({ status: 'success', saved: savedPaper(attention, 3) }),
      'POST /api/collections': () => json({ status: 'success', collection: collection(4, 'Reading list') }, 201),
      'PUT /api/collections/:id/papers/:savedId': () => json({ status: 'success' }),
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(saveToggle()).toHaveAttribute('aria-pressed', 'true'))
    await user.click(summary())
    expect(await screen.findByText('No collections yet.')).toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'New collection' }), 'Reading list')
    await user.click(screen.getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Reading list' })).toBeChecked())
    expect(calls.map((c) => `${c.method} ${c.path}`).slice(-2)).toEqual(['POST /api/collections', 'PUT /api/collections/4/papers/3'])
  })

  it('keeps keyboard focus on a ticked box while the change is on its way, and Escape still closes', async () => {
    const answer = deferred<Response>()
    mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf(savedPaper(attention, 3))),
      'GET /api/collections': () => json({ status: 'success', collections: [collection(1, 'Chapter 1'), collection(2, 'Chapter 2')] }),
      'GET /api/saved/:id': () => json({ status: 'success', saved: savedPaper(attention, 3) }),
      'PUT /api/collections/:id/papers/:savedId': () => answer.promise,
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await waitFor(() => expect(saveToggle()).toHaveAttribute('aria-pressed', 'true'))
    await user.click(summary())
    const first = await screen.findByRole('checkbox', { name: 'Chapter 1' })
    await user.click(first)
    // Busy: the boxes ignore input instead of being disabled (which would drop focus to the page)
    const second = screen.getByRole('checkbox', { name: 'Chapter 2' })
    expect(second).toHaveAttribute('aria-disabled', 'true')
    expect(second).not.toBeDisabled()
    await user.click(second)
    expect(second).not.toBeChecked()
    answer.resolve(json({ status: 'success' }))
    await waitFor(() => expect(first).toBeChecked())
    expect(second).not.toBeChecked()
    expect(second).toHaveFocus()

    // Focus lost to the page (as a browser does when a focused control goes): Escape still closes
    second.blur()
    await user.keyboard('{Escape}')
    expect(summary().closest('details')).not.toHaveAttribute('open')
    expect(summary()).toHaveFocus()
  })

  it('creates a collection only once the list has loaded, and adds it to the whole list', async () => {
    const list = deferred<Response>()
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf(savedPaper(attention, 3))),
      'GET /api/saved/:id': () => json({ status: 'success', saved: savedPaper(attention, 3) }),
      'GET /api/collections': () => list.promise,
      'POST /api/collections': () => json({ status: 'success', collection: collection(7, 'Chapter 3') }, 201),
      'PUT /api/collections/:id/papers/:savedId': () => json({ status: 'success' }),
    })
    const { user } = renderPage(
      <>
        <PaperCard paper={attention} />
        <PaperCard paper={speculative} />
      </>,
      { me: meGithub },
    )
    await waitFor(() => expect(calls).toHaveLength(1))
    const [first, second] = screen.getAllByRole('article')
    await user.click(within(first).getByText('Collections', { selector: 'summary' }))
    await user.type(within(first).getByRole('textbox', { name: 'New collection' }), 'Chapter 3')
    expect(within(first).getByRole('button', { name: 'Add' })).toHaveAttribute('aria-disabled', 'true')
    await user.click(within(first).getByRole('button', { name: 'Add' }))
    expect(calls.some((c) => c.method === 'POST')).toBe(false)

    list.resolve(json({ status: 'success', collections: [collection(1, 'Chapter 1'), collection(2, 'Chapter 2')] }))
    await within(first).findByRole('checkbox', { name: 'Chapter 1' })
    await user.click(within(first).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(within(first).getByRole('checkbox', { name: 'Chapter 3' })).toBeChecked())
    // Another card's picker uses the same list, with the new collection in it
    await user.click(within(second).getByText('Collections', { selector: 'summary' }))
    const boxes = await within(second).findAllByRole('checkbox')
    expect(boxes.map((box) => box.parentElement?.textContent)).toEqual(['Chapter 1', 'Chapter 2', 'Chapter 3'])
    expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/collections')).toHaveLength(1)
  })

  it('closes on a click elsewhere, and keeps keyboard focus on its button without scrolling to it', async () => {
    mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'GET /api/collections': () => json({ status: 'success', collections: [] }),
    })
    const { user } = renderPage(
      <>
        <PaperCard paper={attention} />
        <p>Text further down the page</p>
      </>,
      { me: meGithub },
    )
    await user.click(summary())
    await user.click(await screen.findByRole('textbox', { name: 'New collection' }))
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    await user.click(screen.getByText('Text further down the page'))
    expect(summary().closest('details')).not.toHaveAttribute('open')
    await waitFor(() => expect(summary()).toHaveFocus())
    // The reader may have scrolled far from the button: focusing it mustn't bring it back into view
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it("leaves focus alone after a click elsewhere when focus wasn't in it", async () => {
    mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'GET /api/collections': () => json({ status: 'success', collections: [] }),
    })
    const { user } = renderPage(
      <>
        <PaperCard paper={attention} />
        <p>Text further down the page</p>
      </>,
      { me: meGithub },
    )
    await user.click(summary())
    await screen.findByRole('textbox', { name: 'New collection' })
    act(() => (document.activeElement as HTMLElement | null)?.blur())
    const focus = vi.spyOn(HTMLElement.prototype, 'focus')
    await user.click(screen.getByText('Text further down the page'))
    expect(summary().closest('details')).not.toHaveAttribute('open')
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(focus).not.toHaveBeenCalled()
  })

  it('closes when keyboard focus moves on past it, leaving focus there', async () => {
    mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'GET /api/collections': () => json({ status: 'success', collections: [] }),
    })
    const { user } = renderPage(
      <>
        <PaperCard paper={attention} />
        <button type="button">Next thing</button>
      </>,
      { me: meGithub },
    )
    await user.click(summary())
    await user.click(await screen.findByRole('textbox', { name: 'New collection' }))
    await user.tab() // Add, still in the popover
    expect(summary().closest('details')).toHaveAttribute('open')
    await user.tab()
    expect(screen.getByRole('button', { name: 'Next thing' })).toHaveFocus()
    expect(summary().closest('details')).not.toHaveAttribute('open')
  })

  it('stays open when a click inside it puts focus on the <main> around it', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf(savedPaper(attention, 3))),
      'GET /api/collections': () => json({ status: 'success', collections: [collection(1, 'Reading list')] }),
      'GET /api/saved/:id': () => json({ status: 'success', saved: savedPaper(attention, 3) }),
      'PUT /api/collections/:id/papers/:savedId': () => json({ status: 'success' }),
    })
    // As in the app: a click on something that can't take focus focuses <main>, the nearest
    // focusable element around it
    const { user } = renderPage(
      <main id="main" tabIndex={-1}>
        <PaperCard paper={attention} />
      </main>,
      { me: meGithub },
    )
    await waitFor(() => expect(saveToggle()).toHaveAttribute('aria-pressed', 'true'))
    await user.click(summary())
    const box = await screen.findByRole('checkbox', { name: 'Reading list' })
    // The collection's name, not its box
    await user.click(screen.getByText('Reading list', { selector: 'label' }))
    expect(summary().closest('details')).toHaveAttribute('open')
    await waitFor(() => expect(box).toBeChecked())
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', path: '/api/collections/1/papers/3' })

    // Safari focuses <main> even for a click on a box or button, after focus was in the popover
    await user.click(screen.getByRole('textbox', { name: 'New collection' }))
    act(() => screen.getByRole('main').focus())
    expect(summary().closest('details')).toHaveAttribute('open')
  })

  it('closes on Escape and puts focus back on its button', async () => {
    mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf()),
      'GET /api/collections': () => json({ status: 'success', collections: [] }),
    })
    const { user } = renderPage(<PaperCard paper={attention} />, { me: meGithub })
    await user.click(summary())
    await user.click(await screen.findByRole('textbox', { name: 'New collection' }))
    await user.keyboard('{Escape}')
    expect(summary().closest('details')).not.toHaveAttribute('open')
    expect(summary()).toHaveFocus()
  })
})
