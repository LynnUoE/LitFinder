import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '../App'
import { setCsrfToken } from '../api/client'
import { collection, meDisabled, meGithub, meSignedOut } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { CollectionsPage } from './CollectionsPage'

afterEach(() => {
  setCsrfToken(null)
})

const ids = () => json({ status: 'success', saved: [] })
const rows = () => [...document.querySelectorAll('.collection-row')] as HTMLElement[]
const names = () => rows().map((row) => within(row).getByRole('link').textContent?.trim())

describe('CollectionsPage', () => {
  it('asks a signed-out visitor to sign in', () => {
    renderPage(<CollectionsPage />, { route: '/collections', me: meSignedOut })
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Collections')
    expect(screen.getByRole('heading', { name: 'Sign in to group your saved papers into collections' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Continue with GitHub' })).toHaveAttribute(
      'href',
      '/api/auth/github/login?next=%2Fcollections',
    )
    expect(document.title).toBe('Collections · LitFinder')
  })

  it('is "Page not found" when the server offers no sign-in', () => {
    renderPage(<App />, { route: '/collections', me: meDisabled })
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
    expect(document.title).toBe('Page not found · LitFinder')
  })

  it('lists the collections with their paper counts', async () => {
    mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/collections': () =>
        json({ status: 'success', collections: [collection(2, 'Chapter 1', 1), collection(1, 'Chapter 2', 12)] }),
    })
    renderPage(<CollectionsPage />, { route: '/collections', me: meGithub })
    await waitFor(() => expect(names()).toEqual(['Chapter 1', 'Chapter 2']))
    expect(rows()[0]).toHaveTextContent('1 paper')
    expect(rows()[1]).toHaveTextContent('12 papers')
    expect(within(rows()[0]).getByRole('link')).toHaveAttribute('href', '/collections/2')
  })

  it('says when there are none yet', async () => {
    mockApi({ 'GET /api/saved/ids': ids, 'GET /api/collections': () => json({ status: 'success', collections: [] }) })
    renderPage(<CollectionsPage />, { route: '/collections', me: meGithub })
    expect(await screen.findByRole('heading', { name: 'No collections yet' })).toBeInTheDocument()
    expect(screen.getByText('Group saved papers, for example one collection per thesis chapter.')).toBeInTheDocument()
  })

  it('creates a collection, and shows the server\'s message for a taken name', async () => {
    let created = 0
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/collections': () => json({ status: 'success', collections: [collection(1, 'Thesis')] }),
      'POST /api/collections': ({ body }) => {
        created += 1
        const { name } = body as { name: string }
        return created === 1
          ? json({ status: 'success', collection: collection(7, name.trim()) }, 201)
          : json({ status: 'error', message: `You already have a collection called "${name.trim()}".`, code: 'conflict' }, 409)
      },
    })
    const { user } = renderPage(<CollectionsPage />, { route: '/collections', me: meGithub })
    await waitFor(() => expect(names()).toEqual(['Thesis']))
    const input = screen.getByRole('textbox', { name: 'Name of the new collection' })

    await user.type(input, 'Chapter 2: related work')
    await user.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(names()).toEqual(['Chapter 2: related work', 'Thesis']))
    expect(input).toHaveValue('')
    // The new row may be out of sight: a status message says it was made
    expect(screen.getByRole('status')).toHaveTextContent('Created "Chapter 2: related work"')
    const post = calls.find((c) => c.method === 'POST')
    expect(post?.body).toEqual({ name: 'Chapter 2: related work' })
    expect(post?.headers.get('X-CSRF-Token')).toBe('test-csrf-token')

    await user.type(input, 'Thesis')
    await user.click(screen.getByRole('button', { name: 'Create' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('You already have a collection called "Thesis".')
    expect(input).toHaveValue('Thesis')
  })

  it('renames a collection in place, with Enter', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/collections': () => json({ status: 'success', collections: [collection(1, 'Thesis', 3)] }),
      'PATCH /api/collections/:id': ({ body }) =>
        json({ status: 'success', collection: collection(1, (body as { name: string }).name, 3) }),
    })
    const { user } = renderPage(<CollectionsPage />, { route: '/collections', me: meGithub })
    await user.click(await screen.findByRole('button', { name: 'Rename Thesis' }))
    const input = screen.getByRole('textbox', { name: 'New name for Thesis' })
    expect(input).toHaveFocus()
    await user.clear(input)
    await user.type(input, 'Dissertation{Enter}')
    await waitFor(() => expect(names()).toEqual(['Dissertation']))
    expect(calls.at(-1)).toMatchObject({ method: 'PATCH', path: '/api/collections/1', body: { name: 'Dissertation' } })
    expect(rows()[0]).toHaveTextContent('3 papers')
  })

  it("shows a refused rename in the collection's row, then focuses its link after a rename", async () => {
    let renames = 0
    mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/collections': () => json({ status: 'success', collections: [collection(2, 'Ideas'), collection(1, 'Thesis')] }),
      'PATCH /api/collections/:id': ({ body }) =>
        ++renames === 1
          ? json({ status: 'error', message: 'You already have a collection called "Ideas".', code: 'conflict' }, 409)
          : json({ status: 'success', collection: collection(1, (body as { name: string }).name) }),
    })
    const { user } = renderPage(<CollectionsPage />, { route: '/collections', me: meGithub })
    await waitFor(() => expect(rows()).toHaveLength(2))
    await user.click(within(rows()[1]).getByRole('button', { name: 'Rename Thesis' }))
    const input = screen.getByRole('textbox', { name: 'New name for Thesis' })
    await user.clear(input)
    await user.type(input, 'Ideas{Enter}')
    const alert = await within(rows()[1]).findByRole('alert')
    expect(alert).toHaveTextContent('You already have a collection called "Ideas".')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAccessibleDescription('You already have a collection called "Ideas".')
    expect(input).toHaveFocus()

    await user.clear(input)
    await user.type(input, 'Dissertation{Enter}')
    await waitFor(() => expect(names()).toEqual(['Dissertation', 'Ideas']))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(within(rows()[0]).getByRole('link')).toHaveFocus()
  })

  it('creates nothing until the list has loaded: after a failed load it would look like the only one', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/collections': () =>
        json({ status: 'error', message: 'Accounts are temporarily unavailable.', code: 'unavailable' }, 503),
      'POST /api/collections': () => json({ status: 'success', collection: collection(7, 'Chapter 3') }, 201),
    })
    const { user } = renderPage(<CollectionsPage />, { route: '/collections', me: meGithub })
    expect(await screen.findByText("Couldn't load your collections")).toBeInTheDocument()
    await user.type(screen.getByRole('textbox', { name: 'Name of the new collection' }), 'Chapter 3{Enter}')
    expect(screen.getByRole('button', { name: 'Create' })).toHaveAttribute('aria-disabled', 'true')
    await user.click(screen.getByRole('button', { name: 'Create' }))
    expect(calls.some((c) => c.method === 'POST')).toBe(false)
    expect(screen.getByText("Couldn't load your collections")).toBeInTheDocument()
  })

  it('deletes a collection only after confirming', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/collections': () => json({ status: 'success', collections: [collection(1, 'Thesis'), collection(2, 'Ideas')] }),
      'DELETE /api/collections/:id': () => json({ status: 'success' }),
    })
    const { user } = renderPage(<CollectionsPage />, { route: '/collections', me: meGithub })
    await waitFor(() => expect(rows()).toHaveLength(2))
    await user.click(within(rows()[1]).getByRole('button', { name: 'Delete Ideas' }))
    expect(confirm).toHaveBeenCalledWith('Delete the collection "Ideas"? Its papers stay saved.')
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)

    confirm.mockReturnValue(true)
    await user.click(within(rows()[1]).getByRole('button', { name: 'Delete Ideas' }))
    await waitFor(() => expect(rows()).toHaveLength(1))
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/api/collections/2' })
    // Its row went with the focused button: the row now in its place (here the one before) takes focus
    expect(within(rows()[0]).getByRole('link')).toHaveFocus()
    expect(screen.getByRole('status')).toHaveTextContent('Deleted "Ideas"')

    // The last one: focus goes to the box for a new collection
    await user.click(within(rows()[0]).getByRole('button', { name: 'Delete Thesis' }))
    await waitFor(() => expect(rows()).toHaveLength(0))
    expect(screen.getByRole('textbox', { name: 'Name of the new collection' })).toHaveFocus()
    expect(screen.getByRole('status')).toHaveTextContent('Deleted "Thesis"')
  })

  it('shows the sign-in prompt, where the reader is, when the session has ended', async () => {
    mockApi({
      'GET /api/saved/ids': ids,
      'GET /api/collections': () => json({ status: 'error', message: 'Sign in to continue.', code: 'unauthenticated' }, 401),
      'GET /api/me': () => json(meSignedOut),
    })
    const { location } = renderPage(<CollectionsPage />, { route: '/collections', me: meGithub })
    expect(
      await screen.findByRole('heading', { name: 'Sign in to group your saved papers into collections' }),
    ).toBeInTheDocument()
    expect(location().pathname).toBe('/collections')
  })
})
