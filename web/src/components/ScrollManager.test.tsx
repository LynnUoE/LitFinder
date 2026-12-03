import { act, fireEvent, screen } from '@testing-library/react'
import { Link, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { historyEntryKey } from '../lib/historyEntries'
import { readScrollPosition, saveScrollPosition } from '../lib/scrollPositions'
import { STORAGE_KEYS } from '../lib/storage'
import { renderPage } from '../test/renderPage'
import { ScrollManager } from './ScrollManager'
import { SkipLink } from './SkipLink'

// jsdom doesn't scroll: keep a fake offset that window.scrollTo moves
let offset = 0
const scrollTo = vi.fn<(x: number, y: number) => void>()
const nextFrame = () => act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())))

/** The reader scrolls the page to `y` */
async function scrollPage(y: number) {
  offset = y
  fireEvent.scroll(window)
  await nextFrame()
}

function Pages() {
  const navigate = useNavigate()
  return (
    <>
      <ScrollManager />
      <SkipLink />
      <main id="main" tabIndex={-1}>
        <button type="button" onClick={() => navigate('/paper?id=W1')}>
          Open a paper
        </button>
        <button type="button" onClick={() => navigate(-1)}>
          Go back
        </button>
        <button type="button" onClick={() => navigate(1)}>
          Go forward
        </button>
        <button type="button" onClick={() => navigate('/results?q=x&dropped=1', { replace: true })}>
          Replace
        </button>
      </main>
    </>
  )
}

beforeEach(() => {
  offset = 0
  scrollTo.mockReset()
  scrollTo.mockImplementation((_x, y) => {
    offset = y
  })
  Object.defineProperty(window, 'scrollY', { configurable: true, get: () => offset })
  window.scrollTo = scrollTo as unknown as typeof window.scrollTo
  // jsdom has no history.scrollRestoration
  Object.defineProperty(window.history, 'scrollRestoration', { configurable: true, writable: true, value: 'auto' })
})

afterEach(() => {
  Reflect.deleteProperty(window.history, 'scrollRestoration')
})

describe('ScrollManager', () => {
  it("takes over the browser's scroll restoration", () => {
    renderPage(<Pages />, { route: '/results?q=x' })
    expect(window.history.scrollRestoration).toBe('manual')
  })

  it('records the offset of the entry on screen', async () => {
    const { location } = renderPage(<Pages />, { route: '/results?q=x' })
    await scrollPage(1200)
    expect(readScrollPosition(historyEntryKey(location().key))).toBe(1200)
  })

  it("restores the first entry's offset when it is reloaded, but never on another page load", async () => {
    const first = renderPage(<Pages />, { route: '/results?q=x' })
    expect(first.location().key).toBe('default')
    await scrollPage(1200)
    first.unmount()

    // A reload keeps the entry's history state
    scrollTo.mockClear()
    const reloaded = renderPage(<Pages />, { route: '/results?q=x' })
    expect(scrollTo).toHaveBeenCalledWith(0, 1200)
    reloaded.unmount()

    // Another page load is a new entry, whose state is empty; its router key is "default" too
    window.history.pushState(null, '')
    scrollTo.mockClear()
    renderPage(<Pages />, { route: '/saved' })
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
    expect(scrollTo).not.toHaveBeenCalledWith(0, 1200)
  })

  it('starts a new page (PUSH) at the top, without recording that scroll against the page it left', async () => {
    const { user, location } = renderPage(<Pages />, { route: '/results?q=x' })
    const results = historyEntryKey(location().key)
    await scrollPage(1200)
    scrollTo.mockClear()

    await user.click(screen.getByRole('button', { name: 'Open a paper' }))
    expect(location().pathname).toBe('/paper')
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
    // The scroll event that the jump to the top fires belongs to the new entry
    fireEvent.scroll(window)
    await nextFrame()
    expect(readScrollPosition(results)).toBe(1200)
    expect(readScrollPosition(historyEntryKey(location().key))).toBe(0)
  })

  it('restores the offset saved for the entry on Back and Forward (POP)', async () => {
    const { user, location } = renderPage(<Pages />, { route: '/results?q=x' })
    await scrollPage(1200)
    await user.click(screen.getByRole('button', { name: 'Open a paper' }))
    await scrollPage(300)
    scrollTo.mockClear()

    await user.click(screen.getByRole('button', { name: 'Go back' }))
    expect(location().pathname).toBe('/results')
    expect(scrollTo).toHaveBeenCalledWith(0, 1200)
    expect(offset).toBe(1200)

    scrollTo.mockClear()
    await user.click(screen.getByRole('button', { name: 'Go forward' }))
    expect(location().pathname).toBe('/paper')
    expect(scrollTo).toHaveBeenCalledWith(0, 300)
  })

  it('returns to the top on Back to an entry that was never scrolled', async () => {
    const { user } = renderPage(<Pages />, { route: '/results?q=x' })
    await user.click(screen.getByRole('button', { name: 'Open a paper' }))
    await scrollPage(800)
    scrollTo.mockClear()
    await user.click(screen.getByRole('button', { name: 'Go back' }))
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
  })

  it('holds a restored offset, without scroll anchoring, while the page grows, and stops when the reader scrolls', async () => {
    const { user, location } = renderPage(<Pages />, { route: '/results?q=x' })
    saveScrollPosition(historyEntryKey(location().key), 900)
    await user.click(screen.getByRole('button', { name: 'Open a paper' }))
    // The page is still too short: the browser clamps the offset
    scrollTo.mockImplementation((_x, y) => {
      offset = Math.min(y, 400)
    })
    await user.click(screen.getByRole('button', { name: 'Go back' }))
    const calls = scrollTo.mock.calls.length
    await nextFrame()
    await nextFrame()
    expect(scrollTo.mock.calls.length).toBeGreaterThan(calls)
    expect(scrollTo).toHaveBeenLastCalledWith(0, 900)
    // Content that appears above the offset must not shift it
    expect(document.documentElement.style.getPropertyValue('overflow-anchor')).toBe('none')

    fireEvent.wheel(window)
    const afterWheel = scrollTo.mock.calls.length
    await nextFrame()
    await nextFrame()
    expect(scrollTo.mock.calls.length).toBe(afterWheel)
    expect(document.documentElement.style.getPropertyValue('overflow-anchor')).toBe('')
  })

  it('leaves the scroll alone when the URL is replaced (REPLACE), and Back still finds the offset', async () => {
    const { user, location } = renderPage(<Pages />, { route: '/results?q=x' })
    await scrollPage(500)
    scrollTo.mockClear()
    await user.click(screen.getByRole('button', { name: 'Replace' }))
    expect(location().search).toBe('?q=x&dropped=1')
    expect(scrollTo).not.toHaveBeenCalled()

    // The replaced entry has a new key; the reader's offset goes with it
    await user.click(screen.getByRole('button', { name: 'Open a paper' }))
    scrollTo.mockClear()
    await user.click(screen.getByRole('button', { name: 'Go back' }))
    expect(location().search).toBe('?q=x&dropped=1')
    expect(scrollTo).toHaveBeenCalledWith(0, 500)
  })

  it('starts at the top when a link to the page on screen replaces the entry, as a reload did', async () => {
    const { user, location } = renderPage(
      <>
        <Pages />
        <Link to="/saved">Saved</Link>
      </>,
      { route: '/saved' },
    )
    const before = location().key
    await scrollPage(700)
    scrollTo.mockClear()
    // react-router's <Link> replaces the entry when it points at the current URL
    await user.click(screen.getByRole('link', { name: 'Saved' }))
    expect(location().key).not.toBe(before)
    expect(scrollTo).toHaveBeenCalledWith(0, 0)
  })

  it('does not navigate or scroll when the skip link is used', async () => {
    const { user, location } = renderPage(<Pages />, { route: '/results?q=x' })
    const before = location()
    scrollTo.mockClear()
    await user.click(screen.getByRole('link', { name: 'Skip to content' }))
    expect(document.activeElement).toBe(document.getElementById('main'))
    expect(location()).toBe(before)
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('keeps the newest 50 offsets', () => {
    for (let i = 0; i < 55; i++) saveScrollPosition(`key${i}`, i * 10)
    const stored = JSON.parse(sessionStorage.getItem(STORAGE_KEYS.scroll) ?? '{}')
    expect(Object.keys(stored)).toHaveLength(50)
    expect(readScrollPosition('key4')).toBeUndefined()
    expect(readScrollPosition('key5')).toBe(50)
    expect(readScrollPosition('key54')).toBe(540)
    // Saving an old key again makes it the newest
    saveScrollPosition('key5', 7)
    saveScrollPosition('new', 1)
    expect(readScrollPosition('key5')).toBe(7)
    expect(readScrollPosition('key6')).toBeUndefined()
  })
})
