import { act, screen, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import App from '../App'
import type { Paper } from '../api/types'
import { formatBibtex, formatCitation } from '../lib/format'
import { STORAGE_KEYS } from '../lib/storage'
import { agentResult, searchResult } from '../test/fixtures'
import { renderPage } from '../test/renderPage'
import { SavedPage } from './SavedPage'

const [speculative, , attention] = searchResult.results
// Saved papers as the multi-page app stored them: newest first, with rank and saved_at
const savedLocal: Paper[] = [
  { ...attention, rank: 3, saved_at: '2026-12-02T10:00:00.000Z' },
  { ...speculative, rank: 1, saved_at: '2026-12-01T10:00:00.000Z' },
]
const cards = () => screen.queryAllByRole('article')
const toast = () => screen.getByRole('status')
const savedBadge = () => document.getElementById('saved-count')

describe('SavedPage (papers in this browser)', () => {
  it('lists the saved papers, newest first and without ranks', () => {
    renderPage(<SavedPage />, { savedLocal })
    expect(document.title).toBe('Saved papers · LitFinder')
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Saved papers')
    expect(screen.getByText('Papers you bookmark are kept in this browser.')).toBeInTheDocument()
    expect(document.getElementById('saved-summary')).toHaveTextContent('2 papers')
    expect(cards().map((c) => within(c).getByRole('heading', { level: 3 }).textContent)).toEqual([
      'Attention Is All You Need',
      'Fast Inference from Transformers via Speculative Decoding',
    ])
    cards().forEach((c) => expect(c).toHaveClass('no-rank'))
    expect(screen.queryByLabelText(/^Rank/)).not.toBeInTheDocument()
  })

  it('says "1 paper" for one', () => {
    renderPage(<SavedPage />, { savedLocal: savedLocal.slice(0, 1) })
    expect(document.getElementById('saved-summary')).toHaveTextContent(/^1 paper$/)
  })

  it('passes the saved snapshot to the detail page', async () => {
    const { user, location } = renderPage(<SavedPage />, { savedLocal })
    await user.click(within(cards()[0]).getByRole('link', { name: 'Details' }))
    expect(location()).toMatchObject({ pathname: '/paper', search: '?id=W2963403868', state: { paper: savedLocal[0] } })
  })

  it('copies every paper as BibTeX or as citations', async () => {
    const { user } = renderPage(<SavedPage />, { savedLocal })
    await user.click(screen.getByRole('button', { name: 'Copy all as BibTeX' }))
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(savedLocal.map(formatBibtex).join('\n\n'))
    expect(toast()).toHaveTextContent('BibTeX for all saved papers copied')

    await user.click(screen.getByRole('button', { name: 'Copy all citations' }))
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(savedLocal.map(formatCitation).join('\n\n'))
    expect(toast()).toHaveTextContent('Citations copied')
  })

  it('says so when the clipboard refuses', async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
    const execCommand = document.execCommand
    document.execCommand = vi.fn(() => false)
    try {
      const { user } = renderPage(<SavedPage />, { savedLocal })
      await user.click(screen.getByRole('button', { name: 'Copy all as BibTeX' }))
      expect(toast()).toHaveTextContent("Couldn't copy to the clipboard")
    } finally {
      document.execCommand = execCommand
    }
  })

  it('clears everything after confirming, and keeps it all when cancelled', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { user } = renderPage(<App />, { route: '/saved', savedLocal })
    expect(savedBadge()).toHaveTextContent('2')

    await user.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(confirm).toHaveBeenCalledWith('Remove all saved papers?')
    expect(cards()).toHaveLength(2)

    confirm.mockReturnValue(true)
    await user.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(cards()).toHaveLength(0)
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.saved) ?? 'null')).toEqual([])
    expect(screen.getByRole('heading', { name: 'Nothing saved yet' })).toBeInTheDocument()
    expect(savedBadge()).toBeEmptyDOMElement()
  })

  it('shows the empty state, with no toolbar, when nothing is saved', () => {
    renderPage(<SavedPage />)
    expect(screen.getByRole('heading', { name: 'Nothing saved yet' })).toBeInTheDocument()
    expect(
      screen.getByText(
        'Click the bookmark on any search result to keep it here, then export your list as citations or BibTeX.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Find papers' })).toHaveAttribute('href', '/')
    expect(screen.queryByRole('button', { name: 'Copy all as BibTeX' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Clear all' })).not.toBeInTheDocument()
    expect(document.getElementById('saved-summary')).toBeEmptyDOMElement()
  })

  it('drops a paper from the list, and from the header count, when it is unsaved', async () => {
    const { user } = renderPage(<App />, { route: '/saved', savedLocal })
    await user.click(within(cards()[0]).getByRole('button', { name: 'Remove from saved' }))
    expect(cards()).toHaveLength(1)
    expect(toast()).toHaveTextContent('Removed from saved')
    expect(savedBadge()).toHaveTextContent('1')
    expect(document.getElementById('saved-summary')).toHaveTextContent(/^1 paper$/)
  })

  it('picks up papers saved or removed in another tab', () => {
    renderPage(<App />, { route: '/saved', savedLocal })
    const agentPick = { ...agentResult.results[0], saved_at: '2026-12-03T10:00:00.000Z' }
    act(() => {
      const value = JSON.stringify([agentPick, ...savedLocal])
      localStorage.setItem(STORAGE_KEYS.saved, value)
      window.dispatchEvent(new StorageEvent('storage', { key: STORAGE_KEYS.saved, newValue: value }))
    })
    expect(cards()).toHaveLength(3)
    expect(savedBadge()).toHaveTextContent('3')

    act(() => {
      localStorage.clear()
      window.dispatchEvent(new StorageEvent('storage', { key: null }))
    })
    expect(cards()).toHaveLength(0)
    expect(savedBadge()).toBeEmptyDOMElement()
  })
})
