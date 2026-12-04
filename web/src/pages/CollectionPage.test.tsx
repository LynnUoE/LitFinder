import { screen, waitFor, within } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { afterEach, describe, expect, it } from 'vitest'
import { setCsrfToken } from '../api/client'
import { formatBibtex } from '../lib/format'
import { collection, meGithub, meSignedOut, savedIdsOf, savedPaper, searchResult } from '../test/fixtures'
import { json, mockApi, type MockRequest } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { CollectionRoute } from './CollectionPage'

afterEach(() => {
  setCsrfToken(null)
})

const [speculative, , attention] = searchResult.results
const members = [savedPaper(attention, 3, [5]), savedPaper(speculative, 4, [5])]

const page = (
  <Routes>
    <Route path="/collections/:id" element={<CollectionRoute />} />
  </Routes>
)
const cards = () => screen.queryAllByRole('article')

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}
const titles = () => cards().map((card) => within(card).getByRole('heading', { level: 3 }).textContent)

function routes(extra = {}) {
  return mockApi({
    'GET /api/saved/ids': () => json(savedIdsOf(...members)),
    'GET /api/collections/:id': ({ params }) =>
      params.id === '5'
        ? json({ status: 'success', collection: collection(5, 'Chapter 2', 2), papers: members })
        : json({ status: 'error', message: 'Collection not found', code: 'not_found' }, 404),
    ...extra,
  })
}

describe('CollectionPage', () => {
  it('asks a signed-out visitor to sign in', () => {
    renderPage(page, { route: '/collections/5', me: meSignedOut })
    expect(screen.getByRole('heading', { name: 'Sign in to group your saved papers into collections' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Continue with Google' })).toHaveAttribute(
      'href',
      '/api/auth/google/login?next=%2Fcollections%2F5',
    )
  })

  it("shows the collection's papers, without ranks, linking to their snapshots", async () => {
    routes()
    const { user, location } = renderPage(page, { route: '/collections/5', me: meGithub })
    expect(await screen.findByRole('heading', { level: 1, name: 'Chapter 2' })).toBeInTheDocument()
    await waitFor(() => expect(document.title).toBe('Chapter 2 · LitFinder'))
    expect(titles()).toEqual(['Attention Is All You Need', 'Fast Inference from Transformers via Speculative Decoding'])
    cards().forEach((card) => expect(card).toHaveClass('no-rank'))
    // No collection picker on a collection's own page
    expect(screen.queryByText('Collections', { selector: 'summary' })).not.toBeInTheDocument()

    await user.click(within(cards()[0]).getByRole('link', { name: 'Details' }))
    expect(location()).toMatchObject({ pathname: '/paper', state: { paper: members[0].paper } })
  })

  it('copies the collection as BibTeX', async () => {
    routes()
    const { user } = renderPage(page, { route: '/collections/5', me: meGithub })
    await user.click(await screen.findByRole('button', { name: 'Copy as BibTeX' }))
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith(members.map((m) => formatBibtex(m.paper)).join('\n\n'))
    expect(screen.getByRole('status')).toHaveTextContent('BibTeX for the collection copied')
  })

  it('takes a paper out of the collection; it stays saved', async () => {
    const { calls } = routes({ 'DELETE /api/collections/:id/papers/:savedId': () => json({ status: 'success' }) })
    const { user } = renderPage(page, { route: '/collections/5', me: meGithub })
    await waitFor(() => expect(cards()).toHaveLength(2))
    await user.click(within(cards()[0]).getByRole('button', { name: 'Remove from collection' }))
    await waitFor(() => expect(cards()).toHaveLength(1))
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/collections/5/papers/3' })
    expect(calls.at(-1)?.headers.get('X-CSRF-Token')).toBe('test-csrf-token')
    expect(screen.getByRole('status')).toHaveTextContent('Removed from "Chapter 2"')
    expect(within(cards()[0]).getByRole('button', { name: 'Remove from saved' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('takes out two papers clicked in quick succession, and keeps keyboard focus on the list', async () => {
    const answers = new Map([
      ['3', deferred<Response>()],
      ['4', deferred<Response>()],
    ])
    routes({
      'DELETE /api/collections/:id/papers/:savedId': ({ params }: MockRequest) => answers.get(params.savedId)!.promise,
    })
    const { user } = renderPage(page, { route: '/collections/5', me: meGithub })
    await waitFor(() => expect(cards()).toHaveLength(2))
    const [a, b] = cards()
    await user.click(within(a).getByRole('button', { name: 'Remove from collection' }))
    await user.click(within(b).getByRole('button', { name: 'Remove from collection' }))
    answers.get('3')!.resolve(json({ status: 'success' }))
    await waitFor(() => expect(cards()).toHaveLength(1))
    answers.get('4')!.resolve(json({ status: 'success' }))
    await waitFor(() => expect(cards()).toHaveLength(0))
    // The empty collection's link to the saved papers takes focus
    await waitFor(() => expect(screen.getByRole('link', { name: 'Saved papers' })).toHaveFocus())
  })

  it('says when the collection is not there', async () => {
    const { calls } = routes()
    renderPage(page, { route: '/collections/99', me: meGithub })
    expect(await screen.findByRole('heading', { name: 'Collection not found' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'All collections' })).toHaveAttribute('href', '/collections')
    expect(calls.filter((c) => c.path.startsWith('/api/collections'))).toHaveLength(1)
  })

  it('asks for nothing when the id is not a number', async () => {
    const { calls } = routes()
    renderPage(page, { route: '/collections/abc', me: meGithub })
    expect(screen.getByRole('heading', { name: 'Collection not found' })).toBeInTheDocument()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(calls.filter((c) => c.path.startsWith('/api/collections'))).toHaveLength(0)
  })
})
