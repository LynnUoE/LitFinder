/**
 * "You have 3 papers saved in this browser": offered once signed in, to move the papers saved in
 * this browser into the account. Only the papers the account then has leave the browser; any it
 * couldn't take (no id, a field of the wrong type, over the 2,000-paper limit) stay.
 *
 * Under the header it shows until it is answered in this tab; on the Saved page it shows while any
 * papers remain, and offers to remove them from the browser instead of "Not now".
 */
import { useRef } from 'react'
import { plural } from '../lib/format'
import { useSaved, type ImportSummary } from '../state/saved'
import { useToast } from '../state/toast'
import { Icon } from './Icon'

/** The toast after an import */
export function importMessage(summary: ImportSummary): string {
  if (summary.error && summary.left > 0) return summary.error.message
  const added = `Added ${plural(summary.imported, 'paper')} to your account`
  if (summary.left === 0) {
    const already = summary.duplicates === 1 ? '1 was already there' : `${summary.duplicates} were already there`
    return summary.duplicates > 0 ? `${added} (${already})` : added
  }
  const left =
    summary.left === 1
      ? "1 couldn't be added and is still in this browser"
      : `${summary.left} couldn't be added and are still in this browser`
  const limit = summary.overLimit > 0 ? ' (your account has reached the 2,000-paper limit)' : ''
  return `${added}. ${left}${limit}`
}

export function ImportSavedBanner({ onSavedPage = false }: { onSavedPage?: boolean }) {
  const saved = useSaved()
  const toast = useToast()
  const banner = useRef<HTMLDivElement>(null)
  // Shared with the other banner: an import started under the header goes on while the Saved page shows
  const progress = saved.importing
  const count = saved.localPapers.length

  if (saved.mode !== 'server' || count === 0 || (!onSavedPage && saved.importDismissed)) return null

  /** The banner is about to go: keep keyboard focus in the page instead of losing it */
  const keepFocus = () => {
    if (banner.current?.contains(document.activeElement)) document.getElementById('main')?.focus()
  }

  const add = async () => {
    if (progress) return
    const summary = await saved.importLocal()
    if (summary.left === 0) keepFocus()
    toast(importMessage(summary))
  }

  const removeLocal = () => {
    if (progress) return
    if (!window.confirm("Remove the papers saved only in this browser? This can't be undone.")) return
    keepFocus()
    saved.discardLocal()
  }

  const notNow = () => {
    keepFocus()
    saved.dismissImport()
  }

  // Buttons stay focusable while an import runs (a disabled button would drop keyboard focus)
  const them = count === 1 ? 'it' : 'them'
  const notice = (
    <div ref={banner} className="notice import-banner" role="region" aria-label="Papers saved in this browser">
      <Icon name="fas fa-laptop" />
      <p>You have {plural(count, 'paper')} saved in this browser.</p>
      <div className="notice-actions">
        <button type="button" className="btn btn-primary btn-sm" aria-disabled={progress !== null} onClick={() => void add()}>
          {progress ? (
            <>
              <Icon name="fas fa-circle-notch fa-spin" /> Adding {progress.sent} of {progress.total}…
            </>
          ) : (
            <>
              <Icon name="fas fa-cloud-arrow-up" /> Add {them} to your account
            </>
          )}
        </button>
        {onSavedPage ? (
          <button type="button" className="btn btn-ghost btn-sm" aria-disabled={progress !== null} onClick={removeLocal}>
            <Icon name="far fa-trash-can" /> Remove {them} from this browser
          </button>
        ) : (
          <button type="button" className="btn btn-ghost btn-sm" aria-disabled={progress !== null} onClick={notNow}>
            Not now
          </button>
        )}
      </div>
    </div>
  )
  return onSavedPage ? notice : <div className="container layout-notice">{notice}</div>
}
