/**
 * The progress card while a search runs: elapsed seconds, the typical steps, and Cancel. The steps
 * advance on typical timings, not on server events; the last one stays active until the answer arrives.
 */
import { useEffect, useState } from 'react'
import type { SearchMode } from '../api/types'
import { Icon } from './Icon'

export const LOADING_STEPS: Record<SearchMode, { label: string; at: number }[]> = {
  search: [
    { label: 'Understanding your request', at: 0 },
    { label: 'Searching OpenAlex by meaning', at: 2 },
    { label: 'Ranking papers by relevance', at: 4 },
  ],
  agent: [
    { label: 'Planning searches', at: 0 },
    { label: 'Searching and reading abstracts', at: 5 },
    { label: 'Checking the best candidates', at: 18 },
    { label: 'Writing up the answer', at: 30 },
  ],
}

const TICK_MS = 500

interface LoadingCardProps {
  mode: SearchMode
  onCancel: () => void
}

export function LoadingCard({ mode, onCancel }: LoadingCardProps) {
  const [started] = useState(() => Date.now())
  const [seconds, setSeconds] = useState(0)

  useEffect(() => {
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), TICK_MS)
    return () => clearInterval(timer)
  }, [started])

  const steps = LOADING_STEPS[mode]
  const current = steps.reduce((acc, step, i) => (seconds >= step.at ? i : acc), 0)

  return (
    <>
      {/* Not a live region: the counter would be announced every second */}
      <div className="loading-card">
        <div className="spinner" aria-hidden="true" />
        <div className="loading-text" style={{ flex: 1 }}>
          <h2>{mode === 'agent' ? 'The agent is researching your question' : 'Finding papers'}</h2>
          <p>
            <span id="elapsed">{seconds}</span> s · {mode === 'agent' ? 'usually 20-60 s' : 'usually about 5 s'}
          </p>
          <ul className="loading-steps">
            {steps.map((step, i) => (
              <li
                key={step.label}
                data-step={i}
                className={i < current ? 'done' : i === current ? 'active' : undefined}
              >
                <Icon
                  name={i < current ? 'fas fa-circle-check' : i === current ? 'fas fa-circle-notch fa-spin' : 'far fa-circle'}
                />{' '}
                {step.label}
              </li>
            ))}
          </ul>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" id="cancel-search" onClick={onCancel}>
          <Icon name="fas fa-xmark" /> Cancel
        </button>
      </div>
      {[0, 1, 2].map((i) => (
        <div key={i} className="skeleton" style={{ marginBottom: 12 }}>
          <div className="bar" style={{ width: '70%' }} />
          <div className="bar" style={{ width: '45%' }} />
          <div className="bar" />
          <div className="bar" style={{ width: '90%' }} />
        </div>
      ))}
    </>
  )
}
