/**
 * "Sign in to LitFinder": a native modal <dialog> (focus stays inside, Escape closes it) with a
 * button per provider. Signing in leaves for the provider's page and comes back to this one.
 */
import { useEffect, useId, useRef } from 'react'
import type { Provider } from '../api/types'
import { Icon } from './Icon'
import { ProviderButtons } from './SignInPrompt'

interface SignInDialogProps {
  providers: Provider[]
  reason?: string
  /** The dialog was closed (Escape or Cancel) without signing in */
  onClose: () => void
}

export function SignInDialog({ providers, reason, onClose }: SignInDialogProps) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const reasonId = useId()
  // The latest onClose, for the listener added once
  const closeHandler = useRef(onClose)
  useEffect(() => {
    closeHandler.current = onClose
  }, [onClose])

  useEffect(() => {
    const element = dialog.current
    if (!element) return
    // Where focus goes back to when the dialog closes
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    if (!element.open) element.showModal()
    const onCloseEvent = () => {
      // The close event is queued: one from an earlier close (StrictMode's remount closes and
      // reopens the dialog) can arrive while the dialog is open again
      if (element.open) return
      opener?.focus()
      closeHandler.current()
    }
    element.addEventListener('close', onCloseEvent)
    return () => {
      element.removeEventListener('close', onCloseEvent)
      if (element.open) element.close()
    }
  }, [])

  return (
    <dialog
      ref={dialog}
      className="signin-dialog"
      aria-labelledby={titleId}
      // Read out with the title: why the dialog opened (focus goes straight to the first button)
      aria-describedby={reason ? reasonId : undefined}
    >
      <h2 id={titleId}>Sign in to LitFinder</h2>
      {reason && (
        <p className="signin-reason" id={reasonId}>
          {reason}
        </p>
      )}
      <ProviderButtons providers={providers} />
      <p className="note">We only read your public profile. Searching never needs an account.</p>
      <button type="button" className="btn btn-ghost btn-sm signin-cancel" onClick={() => dialog.current?.close()}>
        <Icon name="fas fa-xmark" /> Cancel
      </button>
    </dialog>
  )
}
