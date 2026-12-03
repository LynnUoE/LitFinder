import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ToastProvider, useToast } from './toast'

function Buttons() {
  const toast = useToast()
  return (
    <>
      <button type="button" onClick={() => toast('Saved')}>
        Save
      </button>
      <button type="button" onClick={() => toast('Citation copied')}>
        Copy
      </button>
    </>
  )
}

afterEach(() => {
  vi.useRealTimers()
})

describe('ToastProvider', () => {
  it('shows a message for 2.2 s, and a new message restarts the timer', () => {
    vi.useFakeTimers()
    render(
      <ToastProvider>
        <Buttons />
      </ToastProvider>,
    )
    const toast = screen.getByRole('status')
    expect(toast).not.toHaveClass('show')

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(toast).toHaveTextContent('Saved')
    expect(toast).toHaveClass('toast', 'show')

    act(() => vi.advanceTimersByTime(2000))
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
    expect(toast).toHaveTextContent('Citation copied')
    act(() => vi.advanceTimersByTime(2000))
    expect(toast).toHaveClass('show')
    act(() => vi.advanceTimersByTime(200))
    expect(toast).not.toHaveClass('show')
  })

  it('replaces the text when the same message is shown again, so it is announced again', () => {
    render(
      <ToastProvider>
        <Buttons />
      </ToastProvider>,
    )
    const toast = screen.getByRole('status')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    const first = toast.firstChild
    expect(first).toHaveTextContent('Saved')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(toast).toHaveTextContent('Saved')
    expect(toast.childNodes).toHaveLength(1)
    expect(toast.firstChild).not.toBe(first)
  })

  it('needs a provider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() => render(<Buttons />)).toThrow('useToast needs a <ToastProvider> above it')
  })
})
