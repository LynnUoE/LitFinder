/**
 * Scrolling between pages, as full page loads used to do it: a new page (PUSH) starts at the top,
 * and Back or Forward (POP) returns to where that entry was scrolled. react-router's
 * <ScrollRestoration> needs a data router, so this does the same job for <BrowserRouter>.
 * Rendered once, in Layout.
 */
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router'
import { historyEntryKey } from '../lib/historyEntries'
import { readScrollPosition, saveScrollPosition } from '../lib/scrollPositions'

/** How long a restored position is held while the page's content settles: this long, and this many frames */
const RESTORE_MS = 1000
const RESTORE_FRAMES = 10

/** Input that means the reader is scrolling: a restore in progress stops instead of fighting them */
const USER_SCROLL_EVENTS = ['wheel', 'touchstart', 'keydown', 'mousedown'] as const

export function ScrollManager() {
  const location = useLocation()
  const navigationType = useNavigationType()
  // The entry on screen. Updated at commit, before any scroll event of the new page can fire, so a
  // scroll caused by the page change is never recorded against the page that was left.
  const shownKey = useRef('')
  // The URL on screen, to tell a reload of the same page from a changed URL on REPLACE
  const shownPath = useRef<string | null>(null)

  useEffect(() => {
    try {
      // The browser would restore its own offset on Back, before React has rendered the page
      if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual'
    } catch {
      // Some embedded browsers refuse; their own restoration then applies
    }
  }, [])

  useEffect(() => {
    let frame = 0
    let pending: { key: string; y: number } | null = null
    const onScroll = () => {
      // Read now, write once per frame: the offset belongs to the entry shown when it scrolled
      if (!shownKey.current) return
      pending = { key: shownKey.current, y: window.scrollY }
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        if (pending) saveScrollPosition(pending.key, pending.y)
        pending = null
      })
    }
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      window.removeEventListener('scroll', onScroll)
      cancelAnimationFrame(frame)
      if (pending) saveScrollPosition(pending.key, pending.y)
    }
  }, [])

  useLayoutEffect(() => {
    const key = historyEntryKey(location.key)
    const path = location.pathname + location.search
    const previousPath = shownPath.current
    shownKey.current = key
    shownPath.current = path
    if (navigationType === 'PUSH') {
      window.scrollTo(0, 0)
      return
    }
    if (navigationType === 'REPLACE') {
      // A link to the page on screen, or the same search again, replaces the entry (react-router's
      // <Link> does that by itself): that is a reload of the page, which full page loads started at the top
      if (path === previousPath) window.scrollTo(0, 0)
      // Otherwise only the URL changed (a dropped parameter): stay where the reader is, and keep that
      // offset with the entry, which now has a new key
      else saveScrollPosition(key, window.scrollY)
      return
    }

    // An entry that was never scrolled was at the top
    const target = readScrollPosition(key) ?? 0
    window.scrollTo(0, target)
    if (target === 0) return

    // The page renders in this commit, but its content can still grow: above the offset (the cards'
    // "Show full abstract" buttons appear a frame later) or below it (a list still loading). The
    // offset was recorded with that content in place, so hold it, with the browser's scroll anchoring
    // off (it would shift the page by whatever appears above), until the content has had time to
    // settle or the reader scrolls. Counting frames as well as time keeps the hold going when frames
    // are delayed, as in a background tab.
    const root = document.documentElement
    const anchoring = root.style.getPropertyValue('overflow-anchor')
    root.style.setProperty('overflow-anchor', 'none')
    const deadline = performance.now() + RESTORE_MS
    let frames = 0
    let frame = 0
    const stop = () => {
      cancelAnimationFrame(frame)
      for (const type of USER_SCROLL_EVENTS) window.removeEventListener(type, stop)
      if (anchoring) root.style.setProperty('overflow-anchor', anchoring)
      else root.style.removeProperty('overflow-anchor')
    }
    const hold = () => {
      frames += 1
      if (frames > RESTORE_FRAMES && performance.now() > deadline) return stop()
      if (Math.abs(window.scrollY - target) > 1) window.scrollTo(0, target)
      frame = requestAnimationFrame(hold)
    }
    for (const type of USER_SCROLL_EVENTS) window.addEventListener(type, stop, { passive: true })
    frame = requestAnimationFrame(hold)
    return stop
  }, [location.key, location.pathname, location.search, navigationType])

  return null
}
