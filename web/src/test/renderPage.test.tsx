import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { copyText } from '../lib/clipboard'
import { renderPage } from './renderPage'

describe('renderPage', () => {
  it('keeps the clipboard stub from setup.ts', async () => {
    const { user } = renderPage(<button type="button">Copy</button>)
    expect(vi.isMockFunction(navigator.clipboard.writeText)).toBe(true)
    await user.click(screen.getByRole('button', { name: 'Copy' }))
    await expect(copyText('Deep learning')).resolves.toBe(true)
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Deep learning')
  })

  it('keeps a clipboard failure a test set up before rendering', async () => {
    vi.mocked(navigator.clipboard.writeText).mockRejectedValue(new DOMException('Denied', 'NotAllowedError'))
    renderPage(<p>Page</p>)
    await expect(navigator.clipboard.writeText('x')).rejects.toMatchObject({ name: 'NotAllowedError' })
  })

  it('starts at the given route with its router state', () => {
    const { location } = renderPage(<p>Page</p>, { route: '/results?q=graphs', state: { from: 'results' } })
    expect(location()).toMatchObject({ pathname: '/results', search: '?q=graphs', state: { from: 'results' } })
  })
})
