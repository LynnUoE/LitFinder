import { Link } from 'react-router'
import type { Paper } from '../api/types'
import { Icon } from '../components/Icon'
import { PaperCard } from '../components/PaperCard'
import { StateMessage } from '../components/StateMessage'
import { copyText } from '../lib/clipboard'
import { formatBibtex, formatCitation, plural } from '../lib/format'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { useSaved } from '../state/saved'
import { useToast } from '../state/toast'

/** React keys for the list; a hand-edited store can repeat an id */
function keysOf(papers: Paper[]): string[] {
  const seen = new Map<string, number>()
  return papers.map((paper) => {
    const n = seen.get(paper.id) ?? 0
    seen.set(paper.id, n + 1)
    return n ? `${paper.id}#${n}` : paper.id
  })
}

export function SavedPage() {
  useDocumentTitle('Saved papers · LitFinder')
  const saved = useSaved()
  const toast = useToast()
  const papers = saved.localPapers
  const keys = keysOf(papers)

  const copyAll = async (format: (paper: Paper) => string, done: string) => {
    toast((await copyText(papers.map(format).join('\n\n'))) ? done : "Couldn't copy to the clipboard")
  }

  const clearAll = () => {
    if (window.confirm('Remove all saved papers?')) void saved.clear()
  }

  return (
    <div className="container">
      <div className="page-title">
        <h1>Saved papers</h1>
        <p>Papers you bookmark are kept in this browser.</p>
      </div>
      <div className="results-meta">
        <div className="count" id="saved-summary">
          {papers.length ? plural(papers.length, 'paper') : ''}
        </div>
        {papers.length > 0 && (
          <div className="toolbar" id="saved-toolbar">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              id="copy-all-bibtex"
              onClick={() => copyAll(formatBibtex, 'BibTeX for all saved papers copied')}
            >
              <Icon name="fas fa-code" /> Copy all as BibTeX
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              id="copy-all-citations"
              onClick={() => copyAll(formatCitation, 'Citations copied')}
            >
              <Icon name="far fa-copy" /> Copy all citations
            </button>
            <button type="button" className="btn btn-ghost btn-sm" id="clear-saved" onClick={clearAll}>
              <Icon name="far fa-trash-can" /> Clear all
            </button>
          </div>
        )}
      </div>
      <div className="paper-list" id="saved-list">
        {papers.length === 0 ? (
          <StateMessage
            icon="far fa-bookmark"
            title="Nothing saved yet"
            text="Click the bookmark on any search result to keep it here, then export your list as citations or BibTeX."
          >
            <Link className="btn btn-primary" to="/">
              <Icon name="fas fa-magnifying-glass" /> Find papers
            </Link>
          </StateMessage>
        ) : (
          papers.map((paper, i) => <PaperCard key={keys[i]} paper={paper} linkState={{ paper }} />)
        )}
      </div>
    </div>
  )
}
