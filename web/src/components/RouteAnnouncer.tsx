/**
 * A page change in the app, made known as a full page load used to be: after a link to a new page
 * (PUSH) or Back and Forward (POP), a polite live region says the new page's title, and when the
 * change dropped keyboard focus (the link that was followed is gone) focus moves to <main>, so Tab
 * goes on from the page's content rather than from the top of the document. Not on the first page,
 * which the browser announces itself, nor on REPLACE (the page on screen with a changed URL).
 * Rendered once, in Layout, after <main>: its effects run after the page's, which set the title.
 */
import { useEffect, useLayoutEffect, useRef } from 'react'
import { useLocation, useNavigationType } from 'react-router'

export function RouteAnnouncer() {
  const location = useLocation()
  const navigationType = useNavigationType()
  const region = useRef<HTMLParagraphElement>(null)
  // The entry on screen (null before the first render), and whether it was reached by a page change
  const shown = useRef<string | null>(null)
  const changed = useRef(false)

  useLayoutEffect(() => {
    // StrictMode runs a mount's effects twice: the same entry is no page change
    if (shown.current === location.key) return
    const first = shown.current === null
    shown.current = location.key
    changed.current = !first && navigationType !== 'REPLACE'
    if (!changed.current) return
    const active = document.activeElement
    if (!active || active === document.body || active === document.documentElement) {
      document.getElementById('main')?.focus({ preventScroll: true })
    }
  }, [location.key, navigationType])

  useEffect(() => {
    if (!changed.current) return
    changed.current = false
    if (region.current) region.current.textContent = document.title
  }, [location.key])

  return <p ref={region} className="sr-only" aria-live="polite" />
}
