import { useEffect } from 'react'

/** Set the tab title while the page is shown, e.g. "Saved papers · LitFinder" */
export function useDocumentTitle(title: string): void {
  useEffect(() => {
    document.title = title
  }, [title])
}
