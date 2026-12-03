import { render, waitFor } from '@testing-library/react'
import { StrictMode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { useApiEffect } from './useApiEffect'

function Probe({ id, run }: { id: string; run: (id: string, signal: AbortSignal) => Promise<void> }) {
  useApiEffect((signal) => run(id, signal), [id, run])
  return null
}

describe('useApiEffect', () => {
  it('runs once under StrictMode', async () => {
    const run = vi.fn(() => Promise.resolve())
    render(
      <StrictMode>
        <Probe id="W1" run={run} />
      </StrictMode>,
    )
    await waitFor(() => expect(run).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(run).toHaveBeenCalledTimes(1)
  })

  it('aborts the running call when the deps change or the component unmounts', async () => {
    const signals: AbortSignal[] = []
    const run = vi.fn((_id: string, signal: AbortSignal) => {
      signals.push(signal)
      return new Promise<void>(() => {})
    })
    const { rerender, unmount } = render(<Probe id="W1" run={run} />)
    await waitFor(() => expect(signals).toHaveLength(1))
    rerender(<Probe id="W2" run={run} />)
    await waitFor(() => expect(signals).toHaveLength(2))
    expect(signals[0].aborted).toBe(true)
    expect(run).toHaveBeenLastCalledWith('W2', signals[1])
    unmount()
    expect(signals[1].aborted).toBe(true)
  })
})
