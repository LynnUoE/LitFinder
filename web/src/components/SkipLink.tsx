import type { MouseEvent } from 'react'

/**
 * "Skip to content" for keyboard users. It focuses <main> directly instead of following #main,
 * so it never adds a history entry (which would read as a Back navigation).
 */
export function SkipLink() {
  const skip = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault()
    document.getElementById('main')?.focus()
  }
  return (
    <a className="skip-link" href="#main" onClick={skip}>
      Skip to content
    </a>
  )
}
