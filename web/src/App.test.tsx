import { screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import App from './App'
import { renderPage } from './test/renderPage'

describe('App shell', () => {
  it('renders the not-found page inside the shared layout', async () => {
    renderPage(<App />, { route: '/no/such/page' })
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'New search' })).toHaveAttribute('href', '/')
    expect(screen.getByRole('navigation', { name: 'Main' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Source on GitHub' })).toHaveAttribute('rel', 'noopener')
    expect(document.title).toBe('Page not found · LitFinder')
  })

  it.each(['/collections', '/collections/3', '/history'])(
    'answers %s with "Page not found" when the server offers no sign-in',
    (route) => {
      renderPage(<App />, { route })
      expect(screen.getByRole('heading', { name: 'Page not found' })).toBeInTheDocument()
      expect(screen.queryByRole('link', { name: 'Collections' })).not.toBeInTheDocument()
    },
  )

  it('marks the current page in the main navigation', () => {
    renderPage(<App />, { route: '/saved' })
    expect(screen.getByRole('link', { name: 'Saved' })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('link', { name: 'Search' })).not.toHaveAttribute('aria-current')
  })

  it('hides icons from assistive technology', () => {
    const { container } = renderPage(<App />, { route: '/nope' })
    const icons = container.querySelectorAll('i')
    expect(icons.length).toBeGreaterThan(0)
    icons.forEach((icon) => expect(icon).toHaveAttribute('aria-hidden', 'true'))
  })

  it('skips to the content without navigating', async () => {
    const { user, location } = renderPage(<App />, { route: '/nope?x=1' })
    const before = location()
    // The MemoryRouter never sees a native #main navigation, so check the real window too
    const historyLength = window.history.length
    const href = window.location.href
    await user.click(screen.getByRole('link', { name: 'Skip to content' }))
    expect(document.activeElement).toBe(document.getElementById('main'))
    expect(location()).toBe(before)
    expect(window.location.hash).toBe('')
    expect(window.location.href).toBe(href)
    expect(window.history.length).toBe(historyLength)
  })
})
