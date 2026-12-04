import { afterEach, describe, expect, it, vi } from 'vitest'
import themeScript from '../../public/theme.js?raw'
import { STORAGE_KEYS } from './storage'
import { chooseTheme, chosenTheme, currentTheme, syncTheme, systemTheme } from './theme'

const html = document.documentElement

/** Make the system's theme dark (jsdom has no matchMedia: light) */
function darkSystem() {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(prefers-color-scheme: dark)',
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

afterEach(() => html.removeAttribute('data-theme'))

describe('theme', () => {
  it('follows the system until the visitor chooses', () => {
    expect(systemTheme()).toBe('light')
    expect(currentTheme()).toBe('light')
    darkSystem()
    expect(systemTheme()).toBe('dark')
    expect(currentTheme()).toBe('dark')
    expect(chosenTheme()).toBeNull()
  })

  it("keeps a choice that differs from the system's theme, on <html> and in this browser", () => {
    chooseTheme('dark')
    expect(html).toHaveAttribute('data-theme', 'dark')
    expect(localStorage.getItem(STORAGE_KEYS.theme)).toBe('"dark"')
    expect(chosenTheme()).toBe('dark')
    expect(currentTheme()).toBe('dark')
  })

  it('goes back to following the system when its own theme is picked', () => {
    chooseTheme('dark')
    chooseTheme('light')
    expect(html).toHaveAttribute('data-theme', 'light')
    expect(localStorage.getItem(STORAGE_KEYS.theme)).toBeNull()

    darkSystem()
    chooseTheme('light')
    expect(html).toHaveAttribute('data-theme', 'light')
    expect(chosenTheme()).toBe('light')
    chooseTheme('dark')
    expect(html).toHaveAttribute('data-theme', 'dark')
    expect(chosenTheme()).toBeNull()
  })

  it("puts the system's new theme on <html> unless the visitor chose one", () => {
    expect(syncTheme()).toBe('light')
    expect(html).toHaveAttribute('data-theme', 'light')
    darkSystem()
    expect(syncTheme()).toBe('dark')
    expect(html).toHaveAttribute('data-theme', 'dark')
    chooseTheme('light')
    expect(syncTheme()).toBe('light')
    expect(html).toHaveAttribute('data-theme', 'light')
  })

  it('ignores a stored value that is not a theme', () => {
    for (const stored of ['"blue"', 'dark', '{"theme":"dark"}']) {
      localStorage.setItem(STORAGE_KEYS.theme, stored)
      expect(chosenTheme()).toBeNull()
      expect(currentTheme()).toBe('light')
    }
  })
})

describe('public/theme.js', () => {
  // The script index.html loads ahead of the stylesheet, run the way a browser runs it
  const run = () => new Function(themeScript)()

  it("sets the system's theme without a choice, or with a damaged one", () => {
    run()
    expect(html).toHaveAttribute('data-theme', 'light')
    for (const stored of ['"blue"', 'dark']) {
      localStorage.setItem(STORAGE_KEYS.theme, stored)
      run()
      expect(html).toHaveAttribute('data-theme', 'light')
    }
    localStorage.clear()
    darkSystem()
    run()
    expect(html).toHaveAttribute('data-theme', 'dark')
  })

  it('applies the choice lib/theme.ts stored, whatever the system says', () => {
    chooseTheme('dark')
    html.removeAttribute('data-theme') // A new page load
    run()
    expect(html).toHaveAttribute('data-theme', 'dark')

    darkSystem()
    chooseTheme('light')
    html.removeAttribute('data-theme')
    run()
    expect(html).toHaveAttribute('data-theme', 'light')
  })

  it("follows the system's theme when it changes", () => {
    let dark = false
    let changed = () => {}
    vi.stubGlobal('matchMedia', () => ({
      get matches() {
        return dark
      },
      addEventListener: (_: string, listener: () => void) => {
        changed = listener
      },
    }))
    run()
    expect(html).toHaveAttribute('data-theme', 'light')
    dark = true
    changed()
    expect(html).toHaveAttribute('data-theme', 'dark')
  })
})
