/**
 * /paper?id=<OpenAlex ID or DOI>: one paper with its abstract, LLM reading notes on request, its
 * topics and its most-cited references.
 *
 * It renders at once from what the browser already knows about the paper (the link's router state,
 * the papers seen in results, or the papers saved in this browser), then loads the full record.
 * When signed in, a saved paper's snapshot is asked for alongside the record, so a saved paper
 * opened in a new tab shows at once too, and still shows if the record can't be loaded.
 */
import { useState } from 'react'
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router'
import { api } from '../api/client'
import type { Analysis, Paper, PublicationReference } from '../api/types'
import { Icon } from '../components/Icon'
import { StateMessage } from '../components/StateMessage'
import { copyText } from '../lib/clipboard'
import {
  cleanTitle,
  formatAuthors,
  formatBibtex,
  formatCitation,
  formatNumber,
  paperUrl,
  typeLabel,
  yearOf,
} from '../lib/format'
import { isPaper, isRecord, readSeen } from '../lib/storage'
import { useApiEffect } from '../lib/useApiEffect'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { useAuth } from '../state/auth'
import { useSaved } from '../state/saved'
import { useToast } from '../state/toast'

type View =
  /** Nothing to show until the details arrive */
  | { kind: 'loading' }
  | { kind: 'error'; title: string; text: string }
  /** `related` is null while the references load */
  | { kind: 'paper'; pub: Paper; related: PublicationReference[] | null; relatedError: boolean }

/** The request for the full record */
type Details =
  | { kind: 'loading' }
  | { kind: 'done'; pub: Paper; related: PublicationReference[]; relatedError: boolean }
  | { kind: 'failed'; message: string }

type Notes =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'done'; analysis: Analysis }
  | { kind: 'failed'; message: string }

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/**
 * The page for the URL's paper. Opening a Key reference changes only `id`, so keying by it starts
 * the new paper clean: no notes, expanded author list or snapshot carries over.
 */
export function PaperRoute() {
  const [params] = useSearchParams()
  return <PaperPage key={params.get('id') ?? ''} />
}

export function PaperPage() {
  const [params] = useSearchParams()
  const location = useLocation()
  const navigate = useNavigate()
  const saved = useSaved()
  const toast = useToast()
  // The page is keyed by the id, so it never changes while the page is mounted
  const [id] = useState(() => params.get('id') ?? '')
  const fromResults = isRecord(location.state) && location.state.from === 'results'

  // What the browser already knows about this paper, in order: the link's router state (saved
  // papers), papers seen in results this session, papers saved in this browser
  const [snapshot] = useState<Paper | null>(() => {
    if (!id) return null
    const state: unknown = location.state
    if (isRecord(state) && isPaper(state.paper) && state.paper.id === id) return state.paper
    const seen = readSeen(id)
    if (seen) return seen
    if (saved.mode === 'server') return null
    return saved.localPapers.find((paper) => paper.id === id) ?? null
  })
  // The agent's explanation, if an agent answer this session picked the paper. A saved paper's
  // snapshot has none, so the papers seen in results are asked too.
  const [agentReason] = useState(() => snapshot?.agent_reason || (id ? readSeen(id)?.agent_reason : undefined) || undefined)

  // The account's snapshot of a saved paper, when signed in and nothing above has the paper
  const [savedSnapshot, setSavedSnapshot] = useState<Paper | null>(null)
  const [details, setDetails] = useState<Details>({ kind: 'loading' })
  const { handleAuthError } = useAuth()
  const [allAuthors, setAllAuthors] = useState(false)
  // Notes live here, not in the rendered record, so notes asked for during the instant render
  // survive the arrival of the full record
  const [notes, setNotes] = useState<Notes>({ kind: 'idle' })
  const [notesRequest, setNotesRequest] = useState<{ paperId: string; attempt: number } | null>(null)

  useApiEffect(
    (signal) => {
      if (!id) return Promise.resolve()
      return api
        .publication(id, signal)
        .then((data) => {
          if (!isRecord(data.publication)) throw new Error('The server returned an unexpected response.')
          // Keep the agent's explanation from the results page, if there was one
          setDetails({
            kind: 'done',
            pub: { ...data.publication, agent_reason: agentReason },
            related: Array.isArray(data.references) ? data.references : [],
            relatedError: data.references === null,
          })
        })
        .catch((error: unknown) => {
          if (!signal.aborted) setDetails({ kind: 'failed', message: messageOf(error) })
        })
    },
    [id, agentReason],
  )

  // Known once the account's saved papers have loaded (a new tab loads them after this page)
  const savedId = id && !snapshot && saved.mode === 'server' ? saved.savedIdOf(id) : undefined
  const detailsDone = details.kind === 'done'
  useApiEffect(
    (signal) => {
      if (!savedId || detailsDone) return Promise.resolve()
      return api.saved.get(savedId, signal).then(
        (body) => {
          const paper: unknown = body.saved?.paper
          if (isPaper(paper) && paper.id === id) setSavedSnapshot(paper)
        },
        (error: unknown) => {
          if (!signal.aborted) handleAuthError(error)
        },
      )
    },
    [savedId, detailsDone, id, handleAuthError],
  )

  const fallback = snapshot ?? savedSnapshot
  let view: View
  if (!id) {
    view = { kind: 'error', title: 'No paper selected', text: 'Open a paper from your search results or saved list.' }
  } else if (details.kind === 'done') {
    view = { kind: 'paper', pub: details.pub, related: details.related, relatedError: details.relatedError }
  } else if (fallback) {
    // Search results carry keyword matches, not OpenAlex topics; topics come with the full record
    view = {
      kind: 'paper',
      pub: { ...fallback, topic_matches: {}, agent_reason: agentReason },
      related: details.kind === 'loading' ? null : [],
      relatedError: details.kind === 'failed',
    }
  } else if (details.kind === 'loading') {
    view = { kind: 'loading' }
  } else {
    view = { kind: 'error', title: "Couldn't load this paper", text: details.message }
  }

  useApiEffect(
    (signal) => {
      if (!notesRequest) return Promise.resolve()
      return api.analyze(notesRequest.paperId, signal).then(
        ({ analysis }) => setNotes({ kind: 'done', analysis }),
        (error: unknown) => {
          if (!signal.aborted) setNotes({ kind: 'failed', message: messageOf(error) })
        },
      )
    },
    [notesRequest],
  )

  useDocumentTitle(view.kind === 'paper' ? `${cleanTitle(view.pub.title).slice(0, 70)} · LitFinder` : 'Paper · LitFinder')

  const back = fromResults ? (
    <Link
      className="back-link"
      id="back-link"
      to="/"
      onClick={(event) => {
        event.preventDefault()
        navigate(-1)
      }}
    >
      <Icon name="fas fa-arrow-left" /> Back to results
    </Link>
  ) : (
    <Link className="back-link" id="back-link" to="/">
      <Icon name="fas fa-arrow-left" /> Back
    </Link>
  )

  if (view.kind !== 'paper') {
    return (
      <div className="container">
        {back}
        <div id="page" aria-live="polite">
          {view.kind === 'loading' ? (
            <div className="skeleton">
              <div className="bar" style={{ width: '75%', height: 20 }} />
              <div className="bar" style={{ width: '40%' }} />
              <div className="bar" style={{ width: '55%' }} />
            </div>
          ) : (
            <StateMessage icon="fas fa-triangle-exclamation" title={view.title} text={view.text} kind="error">
              <Link className="btn btn-ghost" to="/">
                <Icon name="fas fa-magnifying-glass" /> New search
              </Link>
            </StateMessage>
          )}
        </div>
      </div>
    )
  }

  const { pub, related, relatedError } = view
  const title = cleanTitle(pub.title)
  const url = paperUrl(pub)
  const year = yearOf(pub)
  const authors = pub.authors || []
  const abstract = pub.abstract || ''
  const isSaved = saved.isSaved(pub.id)
  const topics = Object.entries(pub.topic_matches || {})
    .filter(([name]) => name.length < 60)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name]) => name)

  const toggleSave = async () => {
    const outcome = await saved.toggle(pub)
    if (outcome === 'saved') toast('Saved')
    else if (outcome === 'removed') toast('Removed from saved')
  }
  const copy = async (text: string, done: string) => {
    toast((await copyText(text)) ? done : "Couldn't copy to the clipboard")
  }
  const generateNotes = () => {
    setNotes({ kind: 'loading' })
    setNotesRequest((request) => ({ paperId: pub.id, attempt: (request?.attempt ?? 0) + 1 }))
  }

  return (
    <div className="container">
      {back}
      <div id="page" aria-live="polite">
        <div className="pub-header">
          <h1>{title}</h1>
          <div className="pub-authors" id="pub-authors">
            {allAuthors ? (
              authors.join(', ')
            ) : (
              <>
                {formatAuthors(authors, 12)}
                {authors.length > 12 && (
                  <>
                    {' '}
                    <button type="button" className="link-btn" id="all-authors" onClick={() => setAllAuthors(true)}>
                      Show all {authors.length}
                    </button>
                  </>
                )}
              </>
            )}
          </div>
          <div className="pub-venue">{[pub.journal, pub.publication_date, typeLabel(pub.type)].filter(Boolean).join(' · ')}</div>
          <div className="pub-stats">
            <div className="stat">
              <div className="value">{formatNumber(pub.citations)}</div>
              <div className="label">Citations</div>
            </div>
            <div className="stat">
              <div className="value">{year || '–'}</div>
              <div className="label">Year</div>
            </div>
            <div className="stat">
              <div className="value">{pub.open_access ? 'Yes' : 'No'}</div>
              <div className="label">Open access</div>
            </div>
          </div>
          <div className="paper-actions">
            {url && (
              <a className="btn btn-primary" href={url} target="_blank" rel="noopener">
                <Icon name="fas fa-arrow-up-right-from-square" /> Read the paper
              </a>
            )}
            <button type="button" className="btn btn-ghost" id="save-btn" aria-pressed={isSaved} onClick={toggleSave}>
              {isSaved ? (
                <>
                  <Icon name="fas fa-bookmark" /> Saved
                </>
              ) : (
                <>
                  <Icon name="far fa-bookmark" /> Save
                </>
              )}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              id="copy-cite"
              onClick={() => copy(formatCitation(pub), 'Citation copied')}
            >
              <Icon name="far fa-copy" /> Copy citation
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              id="copy-bibtex"
              onClick={() => copy(formatBibtex(pub), 'BibTeX copied')}
            >
              <Icon name="fas fa-code" /> BibTeX
            </button>
          </div>
        </div>

        <div className="pub-grid">
          <div>
            {pub.agent_reason && (
              <div className="paper-reason" style={{ margin: '0 0 18px' }}>
                <strong>
                  <Icon name="fas fa-wand-magic-sparkles" /> Why the agent picked it:
                </strong>{' '}
                {pub.agent_reason}
              </div>
            )}
            <section className="panel">
              <h2>Abstract</h2>
              {abstract ? (
                <p className="pub-abstract">{abstract}</p>
              ) : (
                <p className="paper-abstract missing">
                  OpenAlex has no abstract for this paper. Use "Read the paper" to see it at the publisher.
                </p>
              )}
            </section>
            <section className="panel" id="analysis-panel">
              <h2>
                <Icon name="fas fa-wand-magic-sparkles" style={{ color: '#8a5cf6' }} /> Reading notes
              </h2>
              <p className="note" style={{ marginTop: 0 }}>
                An LLM summarizes the key findings, methods and limitations from the abstract. It takes a few seconds and
                uses one LLM call.
              </p>
              {notes.kind !== 'done' && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  id="analyze-btn"
                  disabled={!abstract || notes.kind === 'loading'}
                  title={abstract ? undefined : 'Needs an abstract'}
                  onClick={generateNotes}
                >
                  {notes.kind === 'loading' ? (
                    <>
                      <Icon name="fas fa-circle-notch fa-spin" /> Reading the abstract…
                    </>
                  ) : notes.kind === 'failed' ? (
                    <>
                      <Icon name="fas fa-rotate-right" /> Try again
                    </>
                  ) : (
                    <>
                      <Icon name="fas fa-wand-magic-sparkles" /> Generate reading notes
                    </>
                  )}
                </button>
              )}
              <div id="analysis">
                {notes.kind === 'done' && <ReadingNotes analysis={notes.analysis} />}
                {notes.kind === 'failed' && (
                  <div className="form-error" style={{ marginTop: 12 }}>
                    <Icon name="fas fa-circle-exclamation" />
                    <span>{notes.message}</span>
                  </div>
                )}
              </div>
            </section>
          </div>
          <aside>
            {topics.length > 0 && (
              <section className="panel">
                <h2>Topics</h2>
                <div className="topic-list">
                  {topics.map((topic) => (
                    <span key={topic} className="chip chip-static">
                      {topic}
                    </span>
                  ))}
                </div>
              </section>
            )}
            <section className="panel">
              <h2>Key references</h2>
              <p className="note" style={{ marginTop: -4 }}>
                The most-cited papers this one builds on.
              </p>
              <KeyReferences related={related} failed={relatedError} />
            </section>
          </aside>
        </div>
      </div>
    </div>
  )
}

function ReadingNotes({ analysis }: { analysis: Analysis }) {
  const list = (title: string, items: unknown) =>
    Array.isArray(items) && items.length > 0 ? (
      <div>
        <h3>{title}</h3>
        <ul>
          {items.map((item, i) => (
            <li key={i}>{String(item)}</li>
          ))}
        </ul>
      </div>
    ) : null
  return (
    <div className="analysis-grid" style={{ marginTop: 14 }}>
      {list('Key findings', analysis.key_findings)}
      {list('Methods', analysis.methodology)}
      {list('Applications', analysis.practical_applications)}
      {list('Limitations and open questions', analysis.knowledge_gaps)}
      {/* The model's JSON is not checked by the server: render only text, never an object */}
      {typeof analysis.citation_context === 'string' && analysis.citation_context && (
        <div>
          <h3>When to cite it</h3>
          <p>{analysis.citation_context}</p>
        </div>
      )}
      <p className="note">Generated from the abstract; check the paper before relying on it.</p>
    </div>
  )
}

/** Key references: loading, failed, none, or a list of links (which pass no router state) */
function KeyReferences({ related, failed }: { related: PublicationReference[] | null; failed: boolean }) {
  if (related === null) {
    return (
      <p className="note">
        <Icon name="fas fa-circle-notch fa-spin" /> Loading…
      </p>
    )
  }
  if (failed) return <p className="note">Couldn't load references.</p>
  if (related.length === 0) return <p className="note">OpenAlex lists no references for this paper.</p>
  return (
    <ul className="related-list">
      {related.map((reference, i) => (
        <li key={`${reference.id}-${i}`}>
          <Link to={`/paper?id=${encodeURIComponent(reference.id)}`}>{cleanTitle(reference.title)}</Link>
          <div className="meta">
            {[
              formatAuthors(reference.authors, 2),
              (reference.publication_date || '').slice(0, 4),
              reference.citations != null ? `${formatNumber(reference.citations)} citations` : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </li>
      ))}
    </ul>
  )
}
