import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import App from '../App'
import { setCsrfToken } from '../api/client'
import type { Paper } from '../api/types'
import { STORAGE_KEYS } from '../lib/storage'
import { meGithub, meGoogle, searchResult } from '../test/fixtures'
import { json, mockApi, type MockRequest } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { useAuth } from '../state/auth'
import { Layout } from './Layout'

afterEach(() => {
  setCsrfToken(null)
})

const [speculative, medusa, attention] = searchResult.results

const localPaper = (i: number): Paper => ({
  ...attention,
  id: `W${1000 + i}`,
  title: `Paper ${i}`,
  saved_at: new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString(),
})

const storedLocal = (): Paper[] => JSON.parse(localStorage.getItem(STORAGE_KEYS.saved) ?? '[]')
const banner = () => screen.queryByRole('region', { name: 'Papers saved in this browser' })
const toast = () => screen.getByRole('status')
const imports = (calls: MockRequest[]) => calls.filter((c) => c.path === '/api/saved/import')
const sentIds = (call: MockRequest) => (call.body as { papers: Paper[] }).papers.map((p) => p.id)

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

/**
 * A server holding `account` (paper ids): an import adds every paper of a batch with an id,
 * up to `limit`, unless `failBatch` is that batch's number (1-based)
 */
function server({
  account = [] as string[],
  limit = 2000,
  failBatch = 0,
  firstBatch = null as Promise<void> | null,
  routes = {} as Parameters<typeof mockApi>[0],
} = {}) {
  let batch = 0
  return mockApi({
    ...routes,
    'GET /api/saved/ids': () =>
      json({ status: 'success', saved: account.map((paper_id, i) => ({ saved_id: i + 1, paper_id })) }),
    'POST /api/saved/import': async ({ body }) => {
      batch += 1
      if (batch === 1 && firstBatch) await firstBatch
      if (batch === failBatch) {
        return json({ status: 'error', message: 'Accounts are temporarily unavailable. Please try again later.', code: 'unavailable' }, 503)
      }
      const counts = { imported: 0, duplicates: 0, invalid: 0, over_limit: 0 }
      for (const paper of (body as { papers: Paper[] }).papers) {
        if (!paper.id) counts.invalid += 1
        else if (account.includes(paper.id)) counts.duplicates += 1
        else if (account.length >= limit) counts.over_limit += 1
        else {
          account.push(paper.id)
          counts.imported += 1
        }
      }
      return json({ status: 'success', ...counts })
    },
  })
}

describe('ImportSavedBanner', () => {
  it('is not offered without papers in this browser', () => {
    server()
    renderPage(<Layout>Page</Layout>, { me: meGithub })
    expect(banner()).not.toBeInTheDocument()
  })

  it('moves 230 papers in batches of at most 100, showing its progress', async () => {
    const papers = Array.from({ length: 230 }, (_, i) => localPaper(i))
    const firstBatch = deferred<void>()
    const { calls } = server({ firstBatch: firstBatch.promise })
    const { user } = renderPage(<Layout>Page</Layout>, { me: meGithub, savedLocal: papers })
    expect(banner()).toHaveTextContent('You have 230 papers saved in this browser.')

    await user.click(screen.getByRole('button', { name: 'Add them to your account' }))
    // It keeps keyboard focus while the import runs, and another click starts nothing
    const adding = screen.getByRole('button', { name: 'Adding 100 of 230…' })
    expect(adding).toHaveAttribute('aria-disabled', 'true')
    expect(adding).toHaveFocus()
    await user.click(adding)
    expect(imports(calls)).toHaveLength(1)
    firstBatch.resolve()

    await waitFor(() => expect(toast()).toHaveTextContent('Added 230 papers to your account'))
    expect(imports(calls).map((c) => sentIds(c).length)).toEqual([100, 100, 30])
    expect(imports(calls).flatMap(sentIds)).toEqual(papers.map((p) => p.id))
    // Each paper keeps when it was saved, and only the snapshot fields are sent
    const first = (imports(calls)[0].body as { papers: Paper[] }).papers[0]
    expect(first.saved_at).toBe(papers[0].saved_at)
    expect(first).not.toHaveProperty('relevance_score')
    expect(imports(calls)[0].headers.get('X-CSRF-Token')).toBe('test-csrf-token')
    // Then it asks the account which papers it now has
    expect(calls.at(-1)?.path).toBe('/api/saved/ids')
    expect(storedLocal()).toEqual([])
    expect(banner()).not.toBeInTheDocument()
  })

  it('keeps in the browser only the papers the account does not have, and says why', async () => {
    const noId = { ...speculative, id: '' }
    const { calls } = server({ account: Array.from({ length: 1999 }, (_, i) => `W${i}`) })
    const { user } = renderPage(<Layout>Page</Layout>, { me: meGithub, savedLocal: [attention, noId, medusa] })
    await user.click(screen.getByRole('button', { name: 'Add them to your account' }))
    await waitFor(() =>
      expect(toast()).toHaveTextContent(
        "Added 1 paper to your account. 2 couldn't be added and are still in this browser (your account has reached the 2,000-paper limit)",
      ),
    )
    expect(imports(calls)).toHaveLength(1)
    expect(storedLocal().map((p) => p.id)).toEqual(['', medusa.id])
    // Answered for this tab: the banner under the header doesn't ask again
    expect(banner()).not.toBeInTheDocument()
    expect(sessionStorage.getItem(STORAGE_KEYS.importDismissed)).toBe('true')
  })

  it('counts papers the account already has', async () => {
    server({ account: [attention.id] })
    const { user } = renderPage(<Layout>Page</Layout>, { me: meGithub, savedLocal: [attention, medusa] })
    await user.click(screen.getByRole('button', { name: 'Add them to your account' }))
    await waitFor(() => expect(toast()).toHaveTextContent('Added 1 paper to your account (1 was already there)'))
    expect(storedLocal()).toEqual([])
  })

  it('stops at a failed batch and keeps every paper not yet in the account', async () => {
    const papers = Array.from({ length: 150 }, (_, i) => localPaper(i))
    const { calls } = server({ failBatch: 2 })
    const { user } = renderPage(<Layout>Page</Layout>, { me: meGithub, savedLocal: papers })
    await user.click(screen.getByRole('button', { name: 'Add them to your account' }))
    await waitFor(() =>
      expect(toast()).toHaveTextContent('Accounts are temporarily unavailable. Please try again later.'),
    )
    expect(imports(calls)).toHaveLength(2)
    // The first 100 made it; the 50 of the failed batch stay, so a retry sends only those
    expect(storedLocal().map((p) => p.id)).toEqual(papers.slice(100).map((p) => p.id))
  })

  it('stops when another account is signed in meanwhile, so no batch goes into it', async () => {
    function CheckWhoIsSignedIn() {
      const { refresh } = useAuth()
      return (
        <button type="button" onClick={() => void refresh()}>
          Check
        </button>
      )
    }
    const papers = Array.from({ length: 150 }, (_, i) => localPaper(i))
    const firstBatch = deferred<void>()
    const { calls } = server({ firstBatch: firstBatch.promise, routes: { 'GET /api/me': () => json(meGoogle) } })
    const { user } = renderPage(
      <Layout>
        <CheckWhoIsSignedIn />
      </Layout>,
      { me: meGithub, savedLocal: papers },
    )
    await user.click(screen.getByRole('button', { name: 'Add them to your account' }))
    // Grace signed in in another tab, and this page finds out while the first batch is on its way
    await user.click(screen.getByRole('button', { name: 'Check' }))
    await screen.findByLabelText('Account: Grace Hopper')
    firstBatch.resolve()
    await waitFor(() =>
      expect(toast()).toHaveTextContent('Another account was signed in meanwhile, so the import stopped.'),
    )
    expect(imports(calls)).toHaveLength(1)
    expect(imports(calls)[0].headers.get('X-CSRF-Token')).toBe('test-csrf-token')
    expect(storedLocal()).toHaveLength(150)
  })

  it('runs one import at a time: the Saved page shows the one started under the header', async () => {
    const firstBatch = deferred<void>()
    const { calls } = server({
      firstBatch: firstBatch.promise,
      routes: {
        'GET /api/health_check': () => json({ status: 'healthy', checks: {} }),
        'GET /api/history': () => json({ status: 'success', entries: [], next_before: null }),
        'GET /api/saved': () => json({ status: 'success', papers: [] }),
      },
    })
    const { user } = renderPage(<App />, { me: meGithub, savedLocal: [attention, medusa] })
    await user.click(await screen.findByRole('button', { name: 'Add them to your account' }))
    await user.click(screen.getByRole('link', { name: 'Saved' }))
    const onSavedPage = await screen.findByRole('region', { name: 'Papers saved in this browser' })
    const adding = within(onSavedPage).getByRole('button', { name: 'Adding 2 of 2…' })
    expect(adding).toHaveAttribute('aria-disabled', 'true')
    await user.click(adding)
    await user.click(within(onSavedPage).getByRole('button', { name: 'Remove them from this browser' }))
    expect(imports(calls)).toHaveLength(1)
    expect(storedLocal()).toHaveLength(2)

    firstBatch.resolve()
    await waitFor(() => expect(toast()).toHaveTextContent('Added 2 papers to your account'))
    expect(imports(calls)).toHaveLength(1)
    expect(storedLocal()).toEqual([])
  })

  it('"Not now" hides it for this tab', async () => {
    server()
    const { user, unmount } = renderPage(<Layout>Page</Layout>, { me: meGithub, savedLocal: [attention] })
    await user.click(screen.getByRole('button', { name: 'Not now' }))
    expect(banner()).not.toBeInTheDocument()
    expect(storedLocal()).toHaveLength(1)
    unmount()

    // Still answered after a reload of the page
    renderPage(<Layout>Page</Layout>, { me: meGithub })
    expect(banner()).not.toBeInTheDocument()
  })
})
