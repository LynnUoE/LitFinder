import { useEffect, useState } from 'react'
import { DARK_QUERY, chooseTheme, currentTheme, syncTheme, type Theme } from '../lib/theme'
import { Icon } from './Icon'

/** Switches between the light and the dark theme; the button names the theme it switches to */
export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(currentTheme)

  // public/theme.js has already put the theme on <html>; this covers a page it didn't load on.
  // While the visitor has made no choice the page follows the system, and so does the button
  useEffect(() => {
    syncTheme()
    if (typeof window.matchMedia !== 'function') return
    const media = window.matchMedia(DARK_QUERY)
    const follow = () => setTheme(syncTheme())
    media.addEventListener('change', follow)
    return () => media.removeEventListener('change', follow)
  }, [])

  const other: Theme = theme === 'dark' ? 'light' : 'dark'
  return (
    <button
      type="button"
      className="link-btn theme-toggle"
      onClick={() => {
        chooseTheme(other)
        setTheme(other)
      }}
    >
      <Icon name={other === 'dark' ? 'fas fa-moon' : 'fas fa-sun'} /> {other === 'dark' ? 'Dark theme' : 'Light theme'}
    </button>
  )
}
