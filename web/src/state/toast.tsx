/**
 * One toast at a time ("Saved", "Citation copied"): shown for 2.2 s, and a new toast restarts the timer.
 */
import { Fragment, createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'

const TOAST_MS = 2200

type ShowToast = (message: string) => void

const ToastContext = createContext<ShowToast | null>(null)

export function ToastProvider({ children }: { children: ReactNode }) {
  // `id` changes on every toast, so a repeated message ("Saved" twice) is a new text node and is announced again
  const [toast, setToast] = useState({ message: '', id: 0 })
  const [shown, setShown] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const show = useCallback<ShowToast>((text) => {
    setToast((current) => ({ message: text, id: current.id + 1 }))
    setShown(true)
    clearTimeout(timer.current)
    timer.current = setTimeout(() => setShown(false), TOAST_MS)
  }, [])

  useEffect(() => () => clearTimeout(timer.current), [])

  return (
    <ToastContext value={show}>
      {children}
      {/* Always in the DOM, so screen readers announce each new message */}
      <div className={shown ? 'toast show' : 'toast'} id="toast" role="status">
        <Fragment key={toast.id}>{toast.message}</Fragment>
      </div>
    </ToastContext>
  )
}

/** `toast("Saved")` shows a message at the bottom of the window */
export function useToast(): ShowToast {
  const show = useContext(ToastContext)
  if (!show) throw new Error('useToast needs a <ToastProvider> above it')
  return show
}
