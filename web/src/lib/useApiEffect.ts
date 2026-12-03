import { useEffect, type DependencyList } from 'react'

/**
 * useEffect for API calls: `run(signal)` starts on the next task and is aborted on cleanup.
 *
 * Deferring the start means StrictMode's development mount, unmount and remount sends (and pays
 * for) one request, not two: the first mount's timer is cleared before it fires. `run` handles its
 * own errors; a rejection after the abort is ignored.
 *
 * Pass a plain arrow that returns the promise (`(signal) => load(signal)`, or a `.then` chain), not
 * an `async` one: the exhaustive-deps check treats `run` as an effect callback and warns on async ones.
 */
export function useApiEffect(run: (signal: AbortSignal) => Promise<void>, deps: DependencyList): void {
  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      run(controller.signal).catch((error: unknown) => {
        if (!controller.signal.aborted) console.error(error)
      })
    }, 0)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
    // The caller's deps are checked where it calls useApiEffect (eslint.config.js: additionalHooks)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
}
