import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { STORAGE_KEYS } from '../lib/storage'
import { ThemeToggle } from './ThemeToggle'

const html = document.documentElement

afterEach(() => html.removeAttribute('data-theme'))

describe('ThemeToggle', () => {
  it('switches to the dark theme and back, naming the theme it switches to', async () => {
    const user = userEvent.setup()
    render(<ThemeToggle />)
    await user.click(screen.getByRole('button', { name: 'Dark theme' }))
    expect(html).toHaveAttribute('data-theme', 'dark')
    expect(localStorage.getItem(STORAGE_KEYS.theme)).toBe('"dark"')

    // Light is the system's theme here: picking it stops overriding
    await user.click(screen.getByRole('button', { name: 'Light theme' }))
    expect(html).toHaveAttribute('data-theme', 'light')
    expect(localStorage.getItem(STORAGE_KEYS.theme)).toBeNull()
    expect(screen.getByRole('button', { name: 'Dark theme' })).toBeInTheDocument()
  })

  it('starts from a stored choice', () => {
    localStorage.setItem(STORAGE_KEYS.theme, '"dark"')
    render(<ThemeToggle />)
    expect(screen.getByRole('button', { name: 'Light theme' })).toBeInTheDocument()
    // Also where public/theme.js didn't run: the page is in the theme the button speaks of
    expect(html).toHaveAttribute('data-theme', 'dark')
  })

  it('follows the system while there is no choice, also when the system changes', async () => {
    let dark = true
    const listeners = new Set<() => void>()
    vi.stubGlobal('matchMedia', () => ({
      get matches() {
        return dark
      },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    }))
    const { unmount } = render(<ThemeToggle />)
    expect(screen.getByRole('button', { name: 'Light theme' })).toBeInTheDocument()

    dark = false
    listeners.forEach((listener) => listener())
    expect(await screen.findByRole('button', { name: 'Dark theme' })).toBeInTheDocument()
    expect(html).toHaveAttribute('data-theme', 'light')

    unmount()
    expect(listeners.size).toBe(0)
  })
})
