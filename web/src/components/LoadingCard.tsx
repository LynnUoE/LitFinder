/**
 * The progress card while a search runs: a title, elapsed seconds, the steps, and Cancel, with
 * skeleton cards below. The pipeline's steps advance on typical timings, not on server events; the
 * last one stays active until the answer arrives. The agent's card (AgentTimeline) shows the steps
 * the server streams instead, in the same frame.
 */
import { useEffect, useState, type ReactNode } from 'react'
import { Icon } from './Icon'

export const PIPELINE_STEPS: { label: string; at: number }[] = [
  { label: 'Understanding your request', at: 0 },
  { label: 'Searching OpenAlex by meaning', at: 2 },
  { label: 'Ranking papers by relevance', at: 4 },
]

const TICK_MS = 500

/** Whole seconds since the component mounted */
export function useElapsedSeconds(): number {
  const [started] = useState(() => Date.now())
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), TICK_MS)
    return () => clearInterval(timer)
  }, [started])
  return seconds
}

interface LoadingFrameProps {
  title: string
  /** The line under the title; it starts with the elapsed seconds (`<span id="elapsed">`) */
  meta: ReactNode
  /** The steps, under the title */
  children?: ReactNode
  /** Rows across the card's full width, under the title and Cancel (the agent's timeline) */
  below?: ReactNode
  /** Added to the card's class */
  className?: string
  onCancel: () => void
}

/** The card's frame, shared by the pipeline's and the agent's progress */
export function LoadingFrame({ title, meta, children, below, className, onCancel }: LoadingFrameProps) {
  return (
    <>
      {/* Not a live region: the counter would be announced every second */}
      <div className={className ? `loading-card ${className}` : 'loading-card'}>
        <div className="spinner" aria-hidden="true" />
        <div className="loading-text" style={{ flex: 1 }}>
          <h2>{title}</h2>
          <p>{meta}</p>
          {children}
        </div>
        <button type="button" className="btn btn-ghost btn-sm" id="cancel-search" onClick={onCancel}>
          <Icon name="fas fa-xmark" /> Cancel
        </button>
        {below}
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

/** The pipeline search's progress */
export function LoadingCard({ onCancel }: { onCancel: () => void }) {
  const seconds = useElapsedSeconds()
  const current = PIPELINE_STEPS.reduce((acc, step, i) => (seconds >= step.at ? i : acc), 0)

  return (
    <LoadingFrame
      title="Finding papers"
      meta={
        <>
          <span id="elapsed">{seconds}</span> s · usually about 5 s
        </>
      }
      onCancel={onCancel}
    >
      <ul className="loading-steps">
        {PIPELINE_STEPS.map((step, i) => (
          <li key={step.label} data-step={i} className={i < current ? 'done' : i === current ? 'active' : undefined}>
            <Icon
              name={i < current ? 'fas fa-circle-check' : i === current ? 'fas fa-circle-notch fa-spin' : 'far fa-circle'}
            />{' '}
            {step.label}
          </li>
        ))}
      </ul>
    </LoadingFrame>
  )
}
