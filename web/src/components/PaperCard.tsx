/**
 * A paper in a list (results, saved papers, a collection): title, authors, badges, abstract, the
 * agent's reason, and the save, open, details and copy actions, plus the collection picker when
 * signed in.
 */
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router'
import type { Paper } from '../api/types'
import { copyText } from '../lib/clipboard'
import { cleanTitle, formatAuthors, formatCitation, formatNumber, paperUrl, typeLabel, yearOf } from '../lib/format'
import { useSaved } from '../state/saved'
import { useToast } from '../state/toast'
import { CollectionPicker } from './CollectionPicker'
import { Icon } from './Icon'

interface PaperCardProps {
  paper: Paper
  /** The position in the server's order; saved papers show none */
  rank?: number
  /** Router state for the links to the detail page: {from: 'results'} or {paper} */
  linkState?: unknown
  /** Show the full abstract from the start (the results page brings expanded abstracts back on Back) */
  defaultAbstractExpanded?: boolean
  onAbstractToggle?: (expanded: boolean) => void
  /** Offer the collection picker when signed in (default); a collection's own page doesn't */
  collections?: boolean
  /** More buttons after the card's own actions */
  actions?: ReactNode
}

export function PaperCard({
  paper,
  rank,
  linkState,
  defaultAbstractExpanded,
  onAbstractToggle,
  collections = true,
  actions,
}: PaperCardProps) {
  const saved = useSaved()
  const toast = useToast()
  const isSaved = saved.isSaved(paper.id)
  const title = cleanTitle(paper.title)
  const url = paperUrl(paper)
  const year = yearOf(paper)
  const type = typeLabel(paper.type)
  const abstract = (paper.abstract || '').trim()
  const detailsHref = paper.id ? `/paper?id=${encodeURIComponent(paper.id)}` : null

  const toggleSave = async () => {
    const outcome = await saved.toggle(paper)
    if (outcome === 'saved') toast('Saved')
    else if (outcome === 'removed') toast('Removed from saved')
  }

  const copyCitation = async () => {
    toast((await copyText(formatCitation(paper))) ? 'Citation copied' : "Couldn't copy to the clipboard")
  }

  const saveLabel = isSaved ? 'Remove from saved' : 'Save for later'
  // An account can't keep a paper without an id; only this browser can (local mode, as before)
  const canSave = Boolean(paper.id) || saved.mode === 'local'

  return (
    <article className={rank ? 'paper' : 'paper no-rank'}>
      {rank ? (
        <span className="paper-rank" aria-label={`Rank ${rank}`}>
          {rank}
        </span>
      ) : null}
      {canSave && (
        <button className="save-toggle" type="button" aria-pressed={isSaved} aria-label={saveLabel} title={saveLabel} onClick={toggleSave}>
          <Icon name={`${isSaved ? 'fas' : 'far'} fa-bookmark`} />
        </button>
      )}
      <h3 className="paper-title">
        {detailsHref ? (
          <Link to={detailsHref} state={linkState}>
            {title}
          </Link>
        ) : (
          title
        )}
      </h3>
      <div className="paper-byline">
        <span>{formatAuthors(paper.authors)}</span>
        {paper.journal && <span className="dot venue">{paper.journal}</span>}
        {year && <span className="dot">{year}</span>}
      </div>
      <div className="paper-badges">
        {type && <span className="badge badge-type">{type}</span>}
        <span className="badge">
          <Icon name="fas fa-quote-right" /> {formatNumber(paper.citations)} citations
        </span>
        {paper.open_access && (
          <span className="badge badge-oa">
            <Icon name="fas fa-lock-open" /> Open access
          </span>
        )}
      </div>
      {/* Keyed by the text, so a card that is handed another paper measures and collapses afresh */}
      <Abstract key={abstract} text={abstract} defaultExpanded={defaultAbstractExpanded} onToggle={onAbstractToggle} />
      {paper.agent_reason && (
        <div className="paper-reason">
          <strong>
            <Icon name="fas fa-wand-magic-sparkles" /> Why it's here:
          </strong>{' '}
          {paper.agent_reason}
        </div>
      )}
      <div className="paper-actions">
        {url && (
          <a className="btn btn-ghost btn-sm" href={url} target="_blank" rel="noopener">
            <Icon name="fas fa-arrow-up-right-from-square" /> Open paper
          </a>
        )}
        {detailsHref && (
          <Link className="btn btn-ghost btn-sm" to={detailsHref} state={linkState}>
            <Icon name="fas fa-circle-info" /> Details
          </Link>
        )}
        <button className="btn btn-ghost btn-sm copy-citation" type="button" onClick={copyCitation}>
          <Icon name="far fa-copy" /> Copy citation
        </button>
        {collections && saved.mode === 'server' && Boolean(paper.id) && <CollectionPicker paper={paper} />}
        {actions}
      </div>
    </article>
  )
}

/** Three lines of the abstract, with "Show full abstract" only when that cuts it off */
function Abstract({
  text,
  defaultExpanded = false,
  onToggle,
}: {
  text: string
  defaultExpanded?: boolean
  onToggle?: (expanded: boolean) => void
}) {
  const id = useId()
  const paragraph = useRef<HTMLParagraphElement>(null)
  // An abstract shown in full was cut off before (the toggle only appears then), so it keeps its toggle
  const [clipped, setClipped] = useState(defaultExpanded)
  const [expanded, setExpanded] = useState(defaultExpanded)

  useEffect(() => {
    const element = paragraph.current
    if (!element) return
    // Measure after layout; the clamp hides the overflow, so a taller content box means cut-off text.
    // Again whenever that can change: the card gets narrower (a smaller window, a rotated phone) or
    // the web font arrives
    let active = true
    const measure = () => {
      if (active && element.scrollHeight > element.clientHeight + 2) setClipped(true)
    }
    const frame = requestAnimationFrame(measure)
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    resized?.observe(element)
    void document.fonts?.ready.then(measure)
    return () => {
      active = false
      cancelAnimationFrame(frame)
      resized?.disconnect()
    }
  }, [text])

  if (!text) return <p className="paper-abstract missing">No abstract available in OpenAlex.</p>
  return (
    <>
      <p ref={paragraph} id={id} className={expanded ? 'paper-abstract' : 'paper-abstract clamped'}>
        {text}
      </p>
      <button
        className="link-btn toggle-abstract"
        type="button"
        hidden={!clipped}
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => {
          setExpanded(!expanded)
          onToggle?.(!expanded)
        }}
      >
        {expanded ? 'Show less' : 'Show full abstract'}
      </button>
    </>
  )
}
