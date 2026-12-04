import { act, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { setCsrfToken } from '../api/client'
import type { Paper } from '../api/types'
import { formatBibtex, formatCitation } from '../lib/format'
import { STORAGE_KEYS } from '../lib/storage'
import { agentResult, meGithub, meSignedOut, savedIdsOf, savedPaper, searchResult } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { SavedPage } from './SavedPage'

afterEach(() => {
  setCsrfToken(null)
})

const [speculative, medusa, attention] = searchResult.results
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
    // Clear all went with its toolbar: keyboard focus is on the empty list's link
    expect(screen.getByRole('link', { name: 'Find papers' })).toHaveFocus()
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

describe('SavedPage (signed in)', () => {
  const account = [savedPaper(attention, 7, [1]), savedPaper(speculative, 6)]

  function server(papers = account) {
    let list = [...papers]
    return mockApi({
      'GET /api/saved/ids': () => json(savedIdsOf(...list)),
      'GET /api/saved': () => json({ status: 'success', papers: list }),
      'DELETE /api/saved/:id': ({ params }) => {
        list = list.filter((p) => p.saved_id !== Number(params.id))
        return json({ status: 'success' })
      },
      'DELETE /api/saved': () => {
        const deleted = list.length
        list = []
        return json({ status: 'success', deleted })
      },
    })
  }

  it("lists the account's papers, each with the collection picker and a link to its snapshot", async () => {
    server()
    const { user, location } = renderPage(<App />, { route: '/saved', me: meGithub })
    await waitFor(() => expect(cards()).toHaveLength(2))
    expect(screen.getByText('Papers you bookmark are saved to your account.')).toBeInTheDocument()
    expect(document.getElementById('saved-summary')).toHaveTextContent('2 papers')
    expect(savedBadge()).toHaveTextContent('2')
    cards().forEach((card) => {
      expect(within(card).getByText('Collections', { selector: 'summary' })).toBeInTheDocument()
      expect(within(card).getByRole('button', { name: 'Remove from saved' })).toHaveAttribute('aria-pressed', 'true')
    })
    await user.click(within(cards()[0]).getByRole('link', { name: 'Details' }))
    expect(location()).toMatchObject({ pathname: '/paper', state: { paper: account[0].paper } })
  })

  it('drops an unsaved paper from the list at once', async () => {
    const { calls } = server()
    const { user } = renderPage(<App />, { route: '/saved', me: meGithub })
    await waitFor(() => expect(cards()).toHaveLength(2))
    await user.click(within(cards()[0]).getByRole('button', { name: 'Remove from saved' }))
    expect(cards()).toHaveLength(1)
    expect(savedBadge()).toHaveTextContent('1')
    await waitFor(() => expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/saved/7' }))
  })

  it('clears the account after confirming', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { calls } = server()
    const { user } = renderPage(<App />, { route: '/saved', me: meGithub })
    await waitFor(() => expect(cards()).toHaveLength(2))
    await user.click(screen.getByRole('button', { name: 'Clear all' }))
    expect(confirm).toHaveBeenCalledWith("Remove all saved papers from your account? This can't be undone.")
    expect(await screen.findByRole('heading', { name: 'Nothing saved yet' })).toBeInTheDocument()
    expect(calls.some((c) => c.method === 'DELETE' && c.path === '/api/saved')).toBe(true)
    expect(savedBadge()).toBeEmptyDOMElement()
    expect(screen.getByRole('link', { name: 'Find papers' })).toHaveFocus()
  })

  it('offers to add or remove the papers left in this browser, whatever the banner was told', async () => {
    sessionStorage.setItem(STORAGE_KEYS.importDismissed, 'true')
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    server()
    const leftover = { ...medusa, id: '' }
    const { user } = renderPage(<App />, { route: '/saved', me: meGithub, savedLocal: [leftover] })
    const banner = await screen.findByRole('region', { name: 'Papers saved in this browser' })
    expect(banner).toHaveTextContent('You have 1 paper saved in this browser.')
    expect(within(banner).getByRole('button', { name: 'Add it to your account' })).toBeInTheDocument()
    expect(within(banner).queryByRole('button', { name: 'Not now' })).not.toBeInTheDocument()
    // Only once: not also under the header
    expect(screen.getAllByRole('region', { name: 'Papers saved in this browser' })).toHaveLength(1)

    await user.click(within(banner).getByRole('button', { name: 'Remove it from this browser' }))
    expect(confirm).toHaveBeenCalledWith("Remove the papers saved only in this browser? This can't be undone.")
    expect(screen.queryByRole('region', { name: 'Papers saved in this browser' })).not.toBeInTheDocument()
    expect(JSON.parse(localStorage.getItem(STORAGE_KEYS.saved) ?? 'null')).toEqual([])
    expect(cards()).toHaveLength(2)
  })
})

describe('SavedPage (signed out)', () => {
  it('lists the papers saved in this browser under a notice to sign in', () => {
    renderPage(<SavedPage />, { route: '/saved', me: meSignedOut, savedLocal })
    expect(screen.getByRole('note')).toHaveTextContent(
      'These papers are saved in this browser only. Sign in to keep them in your account.',
    )
    expect(within(screen.getByRole('note')).getByRole('link', { name: 'Continue with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github/login?next=%2Fsaved',
    )
    expect(cards()).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Copy all as BibTeX' })).toBeInTheDocument()
  })

  it('asks to sign in when nothing is saved in this browser', () => {
    renderPage(<SavedPage />, { route: '/saved', me: meSignedOut })
    expect(screen.getByRole('heading', { name: 'Sign in to save papers' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Continue with Google' })).toHaveAttribute(
      'href',
      '/api/auth/google/login?next=%2Fsaved',
    )
    expect(screen.queryByRole('heading', { name: 'Nothing saved yet' })).not.toBeInTheDocument()
  })
})
