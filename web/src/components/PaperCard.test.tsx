import { screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { Paper } from '../api/types'
import { formatCitation } from '../lib/format'
import { STORAGE_KEYS } from '../lib/storage'
import { agentResult, searchResult } from '../test/fixtures'
import { renderPage } from '../test/renderPage'
import { PaperCard } from './PaperCard'

// searchResult: speculative decoding (no DOI), Medusa (no abstract), Attention Is All You Need
const [speculative, medusa, attention] = searchResult.results
const reasoned = agentResult.results[0]

const card = () => screen.getByRole('article')
const toast = () => screen.getByRole('status')
const storedSaved = (): Paper[] => JSON.parse(localStorage.getItem(STORAGE_KEYS.saved) ?? '[]')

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
