/**
 * The home page checks the server once, so a broken backend is reported before the first search
 * rather than after it. Nothing shows while the check runs or when the server is fine.
 */
import { useState } from 'react'
import { ApiError, api } from '../api/client'
import { useApiEffect } from '../lib/useApiEffect'
import { Icon } from './Icon'

export type HealthProblem = 'unreachable' | 'unhealthy'

/** Checks the server once; null while the check runs and when the server is fine */
export function useHealthProblem(): HealthProblem | null {
  const [problem, setProblem] = useState<HealthProblem | null>(null)

  useApiEffect(
    (signal) =>
      api.health(signal).then(
        () => {},
        (error: unknown) => {
          if (signal.aborted) return
          // The health check answers 503 when the server runs but a check failed (its LLM key, its
          // database); any other failure means the server, or the proxy in front of it, isn't answering
          setProblem(error instanceof ApiError && error.status === 503 ? 'unhealthy' : 'unreachable')
        },
      ),
    [],
  )

  return problem
}

export function HealthBanner({ problem }: { problem: HealthProblem }) {
  return (
    <div className="form-error" role="alert">
      {problem === 'unhealthy' ? (
        <>
          <Icon name="fas fa-triangle-exclamation" />
          <span>
            The LitFinder server is running but unhealthy (check its LLM key and database). Searches may fail.
          </span>
        </>
      ) : (
        <>
          <Icon name="fas fa-plug-circle-xmark" />
          <span>Can't reach the LitFinder server. Is the backend running?</span>
        </>
      )}
    </div>
  )
}
