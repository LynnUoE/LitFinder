import { screen, waitFor } from '@testing-library/react'
import { Link, Route, Routes, useNavigate } from 'react-router'
import { describe, expect, it } from 'vitest'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { renderPage } from '../test/renderPage'
import { Layout } from './Layout'

function Page({ title, to }: { title: string; to: string }) {
  useDocumentTitle(`${title} · LitFinder`)
  const navigate = useNavigate()
  return (
    <>
      <h1>{title}</h1>
      <Link to={to}>Go on</Link>
      <button type="button" onClick={() => navigate(-1)}>
        Go back
      </button>
      <button type="button" onClick={() => navigate(`${to}?changed=1`, { replace: true })}>
        Change the URL
      </button>
    </>
  )
}

function Pages() {
  return (
    <Layout>
      <Routes>
        {/* Keyed, so each is a page of its own, as the app's are */}
        <Route path="/" element={<Page key="home" title="Home" to="/first" />} />
        <Route path="/first" element={<Page key="first" title="First" to="/second" />} />
        <Route path="/second" element={<Page key="second" title="Second" to="/first" />} />
      </Routes>
    </Layout>
  )
}

const announced = () => document.querySelector('[aria-live="polite"].sr-only')
const main = () => document.getElementById('main')

describe('RouteAnnouncer', () => {
  it('says nothing about the first page, which the browser announces itself', () => {
    renderPage(<Pages />, { route: '/first' })
    expect(announced()).toBeEmptyDOMElement()
    expect(main()).not.toHaveFocus()
  })

  it("says a new page's title, and moves focus that the followed link took with it to the page", async () => {
    const { user } = renderPage(<Pages />, { route: '/first' })
    await user.click(screen.getByRole('link', { name: 'Go on' }))
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Second')
    await waitFor(() => expect(announced()).toHaveTextContent('Second · LitFinder'))
    // The followed link went with the old page: Tab goes on from the new page's content
    expect(main()).toHaveFocus()

    await user.click(screen.getByRole('button', { name: 'Go back' }))
    await waitFor(() => expect(announced()).toHaveTextContent('First · LitFinder'))
    expect(main()).toHaveFocus()
  })

  it('leaves focus on a link that stays, such as the main navigation', async () => {
    const { user } = renderPage(<Pages />, { route: '/first' })
    const search = screen.getByRole('link', { name: 'Search' })
    await user.click(search)
    await waitFor(() => expect(announced()).toHaveTextContent('Home · LitFinder'))
    expect(search).toHaveFocus()
  })

  it('says nothing when only the URL of the page on screen changes', async () => {
    const { user } = renderPage(<Pages />, { route: '/first' })
    await user.click(screen.getByRole('button', { name: 'Change the URL' }))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(announced()).toBeEmptyDOMElement()
  })
})
