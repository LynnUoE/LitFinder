/**
 * A search refused for now: the demo's usage limit (429) or a busy agent (503 "busy"). It counts
 * down the server's retry delay and keeps "Try again" disabled until then.
 */
import { useEffect, useState } from 'react'
import { ApiError } from '../api/client'
import { Icon } from './Icon'

/** Whether a failed request should show this state rather than a plain error */
export function isRateLimited(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 429 || error.code === 'rate_limited' || error.code === 'busy')
}

/** 42 -> "0:42", 3725 -> "1:02:05" */
export function formatWait(seconds: number): string {
  const s = Math.max(0, Math.ceil(seconds))
  const pad = (n: number) => String(n).padStart(2, '0')
  const hours = Math.floor(s / 3600)
  const minutes = Math.floor((s % 3600) / 60)
  return hours ? `${hours}:${pad(minutes)}:${pad(s % 60)}` : `${minutes}:${pad(s % 60)}`
}

interface RateLimitStateProps {
  error: ApiError
  onRetry: () => void
  /** Agent mode only: the fast search counts against a separate limit */
  onUseFastSearch?: () => void
}

export function RateLimitState({ error, onRetry, onUseFastSearch }: RateLimitStateProps) {
  const [deadline] = useState(() => Date.now() + (error.retryAfter ?? 0) * 1000)
  const [left, setLeft] = useState(() => Math.max(0, Math.ceil(error.retryAfter ?? 0)))

  useEffect(() => {
    if (deadline <= Date.now()) return
    const timer = setInterval(() => {
      const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
      setLeft(seconds)
      if (seconds === 0) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  }, [deadline])

  const busy = error.code === 'busy'
  return (
    <div className="state">
      {/* Announced once when it appears; the countdown below sits outside it, so it isn't read every second */}
      <div role="alert">
        <Icon name={`${busy ? 'fas fa-hourglass-half' : 'fas fa-gauge-high'} big`} />
        <h2>{busy ? 'The agent is busy' : 'Demo limit reached'}</h2>
        <p>{error.message}</p>
      </div>
      {left > 0 && <p className="note">Try again in {formatWait(left)}</p>}
      <div className="chip-row" style={{ justifyContent: 'center' }}>
        <button type="button" className="btn btn-ghost" disabled={left > 0} onClick={onRetry}>
          <Icon name="fas fa-rotate-right" /> Try again
        </button>
        {onUseFastSearch && (
          <button type="button" className="btn btn-ghost" onClick={onUseFastSearch}>
            <Icon name="fas fa-bolt" /> Use fast search instead
          </button>
        )}
      </div>
    </div>
  )
}
