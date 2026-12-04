import { screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setCsrfToken } from '../api/client'
import type { Me } from '../api/types'
import { meGithub, meGoogle, meSignedOut } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { Header } from './Header'

afterEach(() => {
  setCsrfToken(null)
})

const ids = () => json({ status: 'success', saved: [] })

describe('Sign in', () => {
  it('comes back to a results page for a long query in Chinese (the server takes at most 512 characters)', async () => {
    const query = '基于图神经网络的分子性质预测与药物发现方法的综述以及在蛋白质结构预测和药物重定位中的最新进展与挑战分析'.repeat(2)
    const route = `/results?${new URLSearchParams({ q: `${query} & more`, mode: 'agent' })}`
    expect(route.length).toBeGreaterThan(512)
    const { user } = renderPage(<Header />, { me: meSignedOut, route })
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    const href = within(screen.getByRole('dialog')).getByRole('link', { name: 'Continue with GitHub' }).getAttribute('href')
    const next = new URL(href ?? '', 'http://localhost').searchParams.get('next') ?? ''
    expect(next.length).toBeLessThanOrEqual(512)
    // The same page once the server escapes it again (as it does when it sends the browser back)
    expect(encodeURI(next).replace(/%25/g, '%')).toBe(route)
    expect(next).toBe(`/results?q=${query}+%26+more&mode=agent`)
  })

  it('opens the dialog, whose provider links come back to this page', async () => {
    const { user } = renderPage(<Header />, { me: meSignedOut, route: '/results?q=graph+neural+networks&mode=agent' })
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    const dialog = screen.getByRole('dialog', { name: 'Sign in to LitFinder' })
    const next = encodeURIComponent('/results?q=graph+neural+networks&mode=agent')
    expect(within(dialog).getByRole('link', { name: 'Continue with GitHub' })).toHaveAttribute(
      'href',
      `/api/auth/github/login?next=${next}`,
    )
    expect(within(dialog).getByRole('link', { name: 'Continue with Google' })).toHaveAttribute(
      'href',
      `/api/auth/google/login?next=${next}`,
    )
    expect(dialog).toHaveTextContent('We only read your public profile. Searching never needs an account.')

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('offers only the providers the server has', async () => {
    const githubOnly: Me = { ...meSignedOut, providers: ['github'] }
    const { user } = renderPage(<Header />, { me: githubOnly })
    await user.click(screen.getByRole('button', { name: 'Sign in' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getAllByRole('link').map((a) => a.textContent?.trim())).toEqual(['Continue with GitHub'])
  })
})

describe('AccountMenu', () => {
  it('closes when keyboard focus moves on past it', async () => {
    mockApi({ 'GET /api/saved/ids': ids })
    const { user } = renderPage(
      <>
        <Header />
        <button type="button">On the page</button>
      </>,
      { me: meGithub },
    )
    await user.click(screen.getByLabelText('Account: Ada Lovelace'))
    const menu = screen.getByLabelText('Account: Ada Lovelace').closest('details') as HTMLDetailsElement
    expect(menu.open).toBe(true)
    await user.tab()
    expect(screen.getByRole('button', { name: 'Sign out' })).toHaveFocus()
    await user.tab()
    expect(menu.open).toBe(true)
    await user.tab()
    expect(screen.getByRole('button', { name: 'On the page' })).toHaveFocus()
    expect(menu.open).toBe(false)
  })

  it('says who is signed in, with which provider', async () => {
    mockApi({ 'GET /api/saved/ids': ids })
    const { user } = renderPage(<Header />, { me: meGithub })
    await user.click(screen.getByLabelText('Account: Ada Lovelace'))
    expect(screen.getByText('Signed in with GitHub (@ada)')).toBeVisible()
    const avatar = document.querySelector('img.avatar') as HTMLImageElement
    expect(avatar).toHaveAttribute('src', 'https://avatars.githubusercontent.com/u/1')
    expect(avatar).toHaveAttribute('alt', '')
    expect(avatar).toHaveAttribute('referrerpolicy', 'no-referrer')
  })

  it.each([
    ['not a web link', 'javascript:alert(1)'],
    ['not https', 'http://lh3.googleusercontent.com/a/test'],
    ["not on GitHub's or Google's avatar hosts", 'https://example.com/avatar.png'],
  ])('shows initials instead of an avatar that is %s', (_, avatarUrl) => {
    mockApi({ 'GET /api/saved/ids': ids })
    const me: Me = { ...meGoogle, user: { ...meGoogle.user!, avatar_url: avatarUrl } }
    renderPage(<Header />, { me })
    expect(document.querySelector('img.avatar')).toBeNull()
    expect(document.querySelector('.avatar-initials')).toHaveTextContent('GH')
    expect(screen.getByText('Signed in with Google', { exact: false })).toHaveTextContent(/^Signed in with Google$/)
  })

  it('signs out with the CSRF token, then asks /api/me again', async () => {
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'POST /api/auth/logout': () => json({ status: 'success' }),
      'GET /api/me': () => json(meSignedOut),
    })
    const { user } = renderPage(<Header />, { me: meGithub })
    await user.click(screen.getByLabelText('Account: Ada Lovelace'))
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument())
    // The menu and its focused button are gone: keyboard focus stays in the header
    expect(screen.getByRole('button', { name: 'Sign in' })).toHaveFocus()
    const logout = calls.find((c) => c.path === '/api/auth/logout')
    expect(logout?.method).toBe('POST')
    expect(logout?.headers.get('X-CSRF-Token')).toBe('test-csrf-token')
    expect(calls.map((c) => c.path).slice(-2)).toEqual(['/api/auth/logout', '/api/me'])
    expect(screen.getByRole('status')).toHaveTextContent('Signed out')
    expect(screen.queryByRole('link', { name: 'History' })).not.toBeInTheDocument()
  })

  it('says why signing out failed, and stays signed in', async () => {
    mockApi({
      'GET /api/saved/ids': ids,
      'POST /api/auth/logout': () =>
        json({ status: 'error', message: 'This request came from another site.', code: 'csrf' }, 403),
      'GET /api/me': () => json(meGithub),
    })
    const { user } = renderPage(<Header />, { me: meGithub })
    await user.click(screen.getByLabelText('Account: Ada Lovelace'))
    await user.click(screen.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('This request came from another site.'))
    expect(screen.getByRole('link', { name: 'History' })).toBeInTheDocument()
  })

  it('deletes the account only after confirming', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'DELETE /api/me': () => json({ status: 'success' }),
      'GET /api/me': () => json(meSignedOut),
    })
    const { user } = renderPage(<Header />, { me: meGithub })
    await user.click(screen.getByLabelText('Account: Ada Lovelace'))
    await user.click(screen.getByRole('button', { name: 'Delete account…' }))
    expect(confirm).toHaveBeenCalledWith("Delete your account and everything saved in it? This can't be undone.")
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)

    confirm.mockReturnValue(true)
    await user.click(screen.getByRole('button', { name: 'Delete account…' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument())
    const removal = calls.find((c) => c.method === 'DELETE')
    expect(removal?.path).toBe('/api/me')
    expect(removal?.headers.get('X-CSRF-Token')).toBe('test-csrf-token')
    expect(screen.getByRole('status')).toHaveTextContent('Your account was deleted')
  })

  it('shows the page signed out when deleting finds the session already ended', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { calls } = mockApi({
      'GET /api/saved/ids': ids,
      'DELETE /api/me': () => json({ status: 'error', message: 'Sign in to continue.', code: 'unauthenticated' }, 401),
      'GET /api/me': () => json(meSignedOut),
    })
    const { user } = renderPage(<Header />, { me: meGithub })
    await user.click(screen.getByLabelText('Account: Ada Lovelace'))
    await user.click(screen.getByRole('button', { name: 'Delete account…' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Sign in' })).toHaveFocus())
    expect(screen.getByRole('status')).toHaveTextContent('Sign in to continue.')
    expect(screen.queryByRole('link', { name: 'History' })).not.toBeInTheDocument()
    await waitFor(() => expect(calls.filter((c) => c.method === 'GET' && c.path === '/api/me')).toHaveLength(1))
  })
})
