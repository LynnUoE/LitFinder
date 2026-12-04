import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { meDisabled, meGithub, meSignedOut, savedIdsOf, savedPaper, searchResult } from '../test/fixtures'
import { json, mockApi } from '../test/mockApi'
import { renderPage } from '../test/renderPage'
import { Header } from './Header'

const link = (name: string | RegExp) => screen.queryByRole('link', { name })

describe('Header', () => {
  it('has no account links or sign-in when the server offers no sign-in', () => {
    renderPage(<Header />, { me: meDisabled, savedLocal: [searchResult.results[0]] })
    expect(link('Search')).toBeInTheDocument()
    expect(link(/^Saved/)).toBeInTheDocument()
    expect(document.getElementById('saved-count')).toHaveTextContent('1')
    expect(link('Collections')).not.toBeInTheDocument()
    expect(link('History')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
  })

  it('offers sign-in, but no Collections or History, to a signed-out visitor', () => {
    renderPage(<Header />, { me: meSignedOut })
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeInTheDocument()
    expect(link('Collections')).not.toBeInTheDocument()
    expect(link('History')).not.toBeInTheDocument()
  })

  it('shows Collections, History and the account menu when signed in, with the account\'s count', async () => {
    const saved = [savedPaper(searchResult.results[0], 1), savedPaper(searchResult.results[1], 2)]
    mockApi({ 'GET /api/saved/ids': () => json(savedIdsOf(...saved)) })
    renderPage(<Header />, { me: meGithub, route: '/history', savedLocal: [searchResult.results[2]] })
    expect(link('Collections')).toHaveAttribute('href', '/collections')
    expect(link('History')).toHaveAttribute('aria-current', 'page')
    expect(screen.queryByRole('button', { name: 'Sign in' })).not.toBeInTheDocument()
    expect(screen.getByLabelText('Account: Ada Lovelace')).toBeInTheDocument()
    // The account's papers, not the one left in this browser
    expect(await screen.findByText('2')).toHaveAttribute('id', 'saved-count')
  })
})
