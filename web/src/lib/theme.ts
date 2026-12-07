/**
 * Light or dark. The page follows the system's setting until the visitor picks the other theme;
 * that choice is kept in this browser. The theme in use is always on <html data-theme>, which the
 * stylesheet reads; public/theme.js puts it there before the first paint.
 */
import { STORAGE_KEYS, readJson, removeItem, writeJson } from './storage'

export type Theme = 'light' | 'dark'

export const DARK_QUERY = '(prefers-color-scheme: dark)'

const isTheme = (value: unknown): value is Theme => value === 'light' || value === 'dark'

/** The system's theme (light where the browser can't say) */
export function systemTheme(): Theme {
  return typeof window.matchMedia === 'function' && window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light'
}

/** The theme the visitor picked in this browser, if any */
export function chosenTheme(): Theme | null {
  return readJson<Theme | null>(STORAGE_KEYS.theme, null, isTheme)
}

/** The theme the page should be shown in: the visitor's choice, else the system's */
export function currentTheme(): Theme {
  return chosenTheme() ?? systemTheme()
}

/** Put the current theme on <html> (after the system's theme changed) and return it */
export function syncTheme(): Theme {
  const theme = currentTheme()
  document.documentElement.setAttribute('data-theme', theme)
  return theme
}

/**
 * Show the page in `theme`. Only a choice that differs from the system's theme is kept: picking
 * the system's own theme goes back to following it, so there is no third "automatic" setting.
 */
export function chooseTheme(theme: Theme): void {
  if (theme === systemTheme()) removeItem(STORAGE_KEYS.theme)
  else writeJson(STORAGE_KEYS.theme, theme)
  // Set from `theme`, not from storage: where storage is blocked the choice lasts until a reload
  document.documentElement.setAttribute('data-theme', theme)
}
