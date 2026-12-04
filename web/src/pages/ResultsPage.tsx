/**
 * /results?q=...&mode=agent|search&from&to&minc&type&oa: runs the search in the URL, shows progress
 * while it runs, then the papers with sorting and narrowing in the browser.
 *
 * In agent mode the steps stream in as the agent takes them (AgentTimeline). With &run=<id> (a link
 * from the signed-in user's history) it shows that saved agent answer instead, and never runs the
 * agent unless asked to ("Run again").
 *
 * The response is cached in sessionStorage under the URL (the newest 20), so reloading the page or
 * coming Back to it shows the same answer without paying for the search again. How the reader left
 * the list (sort, filters, open panels, expanded abstracts) is kept per history entry, so Back
 * brings that back too.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { ApiError, api } from '../api/client'
import { streamAgentSearch } from '../api/stream'
import type { AgentAuthor, AgentInfo, Paper, RecallPlan } from '../api/types'
import { AgentCard } from '../components/AgentCard'
import {
  AgentTimeline,
  EMPTY_TIMELINE,
  TimelineSteps,
  applyAgentEvent,
  hasActivity,
  type Timeline,
} from '../components/AgentTimeline'
import { Icon } from '../components/Icon'
import { LoadingCard } from '../components/LoadingCard'
import { PaperCard } from '../components/PaperCard'
import { PeopleCard } from '../components/PeopleCard'
import { QueryPlan } from '../components/QueryPlan'
import { RateLimitState, isRateLimited } from '../components/RateLimitState'
import {
  NO_REFINEMENT,
  RefinePanel,
  SORT_LABELS,
  activeRefinements,
  refinePapers,
  typesIn,
  type RankedPaper,
  type Refinement,
  type SortOrder,
} from '../components/RefinePanel'
import { SearchForm } from '../components/SearchForm'
import { SignInPrompt } from '../components/SignInPrompt'
import { StateMessage } from '../components/StateMessage'
import { plural } from '../lib/format'
import { historyEntryKey, readEntryValue, saveEntryValue } from '../lib/historyEntries'
import { hasFilters, pipelineOptions, resultsUrl, runFromParams, searchFromParams } from '../lib/searchParams'
import {
  STORAGE_KEYS,
  addRecentSearch,
  cacheResult,
  isPaper,
  isRecord,
  readJson,
  rememberSeen,
  removeItem,
  resultCacheKey,
} from '../lib/storage'
import { useApiEffect } from '../lib/useApiEffect'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { useAuth } from '../state/auth'

/** A response body as the page reads it: a pipeline result, or an agent answer with `summary` and `agent` */
interface ResultBody {
  results: Paper[]
  metadata?: { processing_time?: number; recall?: RecallPlan | null }
  summary?: string
  authors?: AgentAuthor[]
  agent?: AgentInfo
}

/** The cached JSON is the server's, but the user can edit storage: check what the page relies on */
function isResultBody(value: unknown): value is ResultBody {
  return (
    isRecord(value) &&
    Array.isArray(value.results) &&
    value.results.every(isPaper) &&
    (value.summary === undefined || typeof value.summary === 'string') &&
    (value.metadata === undefined || isRecord(value.metadata)) &&
    (value.agent === undefined || isRecord(value.agent)) &&
    (value.authors === undefined || Array.isArray(value.authors))
  )
}

/** How the reader left a results entry; Back brings it back, as the old page's form controls came back */
interface ResultsView {
  sort: SortOrder
  refinement: Refinement
  refineOpen: boolean
  /** "How it searched" is open */
  traceOpen: boolean
  /** Ranks of the papers whose full abstract is shown */
  expanded: number[]
}

function isResultsView(value: unknown): value is ResultsView {
  if (!isRecord(value) || !isRecord(value.refinement)) return false
  const { refinement } = value
  return (
    typeof value.sort === 'string' &&
    Object.hasOwn(SORT_LABELS, value.sort) &&
    typeof refinement.from === 'string' &&
    typeof refinement.minCitations === 'string' &&
    typeof refinement.type === 'string' &&
    typeof refinement.openAccess === 'boolean' &&
    typeof value.refineOpen === 'boolean' &&
    typeof value.traceOpen === 'boolean' &&
    Array.isArray(value.expanded) &&
    value.expanded.every((rank) => typeof rank === 'number')
  )
}

type View =
  /** No query in the URL */
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'cancelled' }
  | { kind: 'error'; message: string }
  /** A usage limit or a busy agent: retry after a countdown */
  | { kind: 'limited'; error: ApiError }
  /** `fresh` when it just arrived from the server (not from the cache); `savedAt` for a saved agent answer */
  | { kind: 'results'; result: ResultBody; fresh: boolean; savedAt?: string }
  /** A saved agent answer (&run=) that is loading, gone, or needs sign-in */
  | { kind: 'run'; state: 'loading' | 'missing' | 'signed-out' }
  | { kind: 'run-error'; message: string }

/** The saved agent answer, as loaded */
type SavedRun =
  | { kind: 'loading' }
  | { kind: 'missing' }
  | { kind: 'error'; message: string }
  | { kind: 'loaded'; result: ResultBody; createdAt: string }

const savedDate = (iso: string): string => {
  const date = new Date(iso)
  return Number.isNaN(date.getTime())
    ? ''
    : new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

/**
 * The page for one history entry, as a full page load used to be: a new search is a new page, and
 * so is the same search again (the search box replaces the entry then, as a reload did), which
 * shows the cached answer or, after a failure or Cancel, searches again.
 */
export function ResultsRoute() {
  const location = useLocation()
  return <ResultsPage key={location.key} />
}

export function ResultsPage() {
  const location = useLocation()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  // The page is keyed by the history entry, so these never change while it is mounted
  const [search] = useState(() => searchFromParams(searchParams))
  const [cacheKey] = useState(() => resultCacheKey(location.search))
  const [entryKey] = useState(() => historyEntryKey(location.key))
  // A saved agent answer to show instead of searching
  const [run] = useState(() => (search.query ? runFromParams(searchParams) : null))
  const { me, handleAuthError } = useAuth()
  // Read when an answer arrives (who is signed in may become known after the search started)
  const signedIn = useRef(false)
  useEffect(() => {
    signedIn.current = Boolean(me?.user)
  }, [me])

  // Read the cache now, not in an effect: on Back the list is then in the first commit, where
  // ScrollManager restores the reader's offset
  const [searchView, setView] = useState<View>(() => {
    if (!search.query) return { kind: 'idle' }
    if (run !== null) return { kind: 'run', state: 'loading' }
    const cached = readJson<ResultBody | null>(cacheKey, null, isResultBody, 'session')
    return cached ? { kind: 'results', result: cached, fresh: false } : { kind: 'loading' }
  })
  // Each attempt sends one request; 0 means none is needed (no query, the cache answered, or a
  // saved answer is shown)
  const [attempt, setAttempt] = useState(() => (searchView.kind === 'loading' ? 1 : 0))

  // The saved answer: asked for once it is known that someone is signed in (free: no LLM call), and
  // again for another account signed in meanwhile; kept with the user it was loaded for
  const [savedRun, setSavedRun] = useState<{ userId: number | null; run: SavedRun }>({
    userId: null,
    run: { kind: 'loading' },
  })
  const [runAttempt, setRunAttempt] = useState(0)
  const runUser = me?.user?.id ?? null
  const runId = typeof run === 'number' && runUser !== null ? run : null
  useApiEffect(
    (signal) => {
      if (runId === null) return Promise.resolve()
      const loaded = (state: SavedRun) => setSavedRun({ userId: runUser, run: state })
      return api.agentRun(runId, signal).then(
        ({ run: stored }) => {
          if (isResultBody(stored.result)) loaded({ kind: 'loaded', result: stored.result, createdAt: stored.created_at })
          else loaded({ kind: 'error', message: 'The server returned an unexpected response.' })
        },
        (error: unknown) => {
          // Signed out (401) or sign-in turned off: the page shows that instead
          if (signal.aborted || handleAuthError(error)) return
          if (error instanceof ApiError && error.status === 404) loaded({ kind: 'missing' })
          else loaded({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
        },
      )
    },
    [runId, runUser, runAttempt, handleAuthError],
  )

  const view = useMemo<View>(() => {
    if (run === null || searchView.kind !== 'run') return searchView
    if (me === null) return { kind: 'run', state: 'loading' }
    if (run === 'invalid' || !me.accounts_enabled) return { kind: 'run', state: 'missing' }
    if (!me.user) return { kind: 'run', state: 'signed-out' }
    // Another user's answer (the one signed in before) never shows
    const shown: SavedRun = savedRun.userId === me.user.id ? savedRun.run : { kind: 'loading' }
    if (shown.kind === 'loaded') {
      return { kind: 'results', result: shown.result, fresh: false, savedAt: shown.createdAt }
    }
    if (shown.kind === 'error') return { kind: 'run-error', message: shown.message }
    return { kind: 'run', state: shown.kind }
  }, [run, searchView, me, savedRun])
  // What the agent has done in this attempt, as its events arrive; kept after a failure
  const [timeline, setTimeline] = useState<Timeline>(EMPTY_TIMELINE)
  // Cancel aborts the request in flight; leaving the page aborts it too
  const cancelRequest = useRef<AbortController | null>(null)

  // Read now too, so the list in the first commit is the one the saved scroll offset belongs to
  const [restored] = useState(() => readEntryValue(STORAGE_KEYS.resultsView, entryKey, isResultsView))
  const [sort, setSort] = useState<SortOrder>(restored?.sort ?? 'relevance')
  const [refinement, setRefinement] = useState<Refinement>(restored?.refinement ?? NO_REFINEMENT)
  const [refineOpen, setRefineOpen] = useState(restored?.refineOpen ?? false)
  const [traceOpen, setTraceOpen] = useState(restored?.traceOpen ?? false)
  const [expanded, setExpanded] = useState<number[]>(restored?.expanded ?? [])
  const countRef = useRef<HTMLDivElement>(null)
  const agentHeadingRef = useRef<HTMLHeadingElement>(null)
  const runAgainRef = useRef<HTMLButtonElement>(null)

  useDocumentTitle(search.query ? `${search.query.slice(0, 60)} · LitFinder` : 'Results · LitFinder')

  useApiEffect(
    (signal) => {
      if (!attempt) return Promise.resolve()
      const controller = new AbortController()
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort)
      cancelRequest.current = controller
      const request: Promise<ResultBody> =
        search.mode === 'agent'
          ? streamAgentSearch(search.query, {
              signal: controller.signal,
              onEvent: (event) => {
                if (!controller.signal.aborted) setTimeline((current) => applyAgentEvent(current, event))
              },
            })
          : api.search(search.query, pipelineOptions(search), controller.signal)
      return request
        .then(
          (result) => {
            cacheResult(cacheKey, result)
            // A signed-in user's searches go into their account's history instead
            if (!signedIn.current) addRecentSearch(search.query, search.mode)
            setView({ kind: 'results', result, fresh: true })
          },
          (error: unknown) => {
            if (signal.aborted) return // The page was left or the request replaced
            if (controller.signal.aborted) setView({ kind: 'cancelled' })
            else if (isRateLimited(error)) setView({ kind: 'limited', error })
            else setView({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
          },
        )
        .finally(() => {
          signal.removeEventListener('abort', abort)
          if (cancelRequest.current === controller) cancelRequest.current = null
        })
    },
    [attempt, search, cacheKey],
  )

  const retry = () => {
    setView({ kind: 'loading' })
    setTimeline(EMPTY_TIMELINE)
    setAttempt((n) => n + 1)
  }
  const goTo = (mode: 'search' | 'agent') => navigate(resultsUrl({ ...search, mode }))
  // The same search without the saved answer: runs the agent again (an answer this tab cached for
  // that URL would otherwise show instead)
  const runAgain = () => {
    const url = resultsUrl(search)
    removeItem(resultCacheKey(url.slice(url.indexOf('?'))), 'session')
    navigate(url)
  }
  const runAgainButton = (
    <button type="button" className="btn btn-ghost" onClick={runAgain}>
      <Icon name="fas fa-rotate-right" /> Run again
    </button>
  )

  const result = view.kind === 'results' ? view.result : null
  const papers = useMemo<RankedPaper[]>(
    () => (result && Array.isArray(result.results) ? result.results.map((paper, i) => ({ ...paper, rank: i + 1 })) : []),
    [result],
  )
  const agent = result?.agent && isRecord(result.agent) ? result.agent : null
  const authors = result && Array.isArray(result.authors) ? result.authors : []
  const shown = useMemo(() => refinePapers(papers, refinement, sort), [papers, refinement, sort])
  const types = useMemo(() => typesIn(papers), [papers])

  useEffect(() => {
    // For the detail page's instant render
    if (papers.length) rememberSeen(papers)
  }, [papers])

  useEffect(() => {
    saveEntryValue(STORAGE_KEYS.resultsView, entryKey, { sort, refinement, refineOpen, traceOpen, expanded }, isResultsView)
  }, [entryKey, sort, refinement, refineOpen, traceOpen, expanded])

  useEffect(() => {
    // A new answer moves focus to the top of the results (not on a cache hit: Back keeps the reader's
    // place), unless the reader is busy elsewhere meanwhile, such as typing a new request. Focus on
    // <main> counts as nowhere: a click on the page's text, or "Skip to content", puts it there
    if (view.kind !== 'results' || !view.fresh) return
    const active = document.activeElement
    if (active && active !== document.body && active !== document.documentElement && active.id !== 'main') return
    const heading = countRef.current ?? agentHeadingRef.current
    if (!heading) return
    heading.focus({ preventScroll: true })
    // The answer takes the progress card's place. The agent's timeline can grow past a screen, and
    // a reader who scrolled down to follow it would land in the middle of the list: bring the top
    // of the results back into view, under the sticky header (its scroll-margin-top)
    const margin = parseFloat(getComputedStyle(heading).scrollMarginTop) || 0
    if (heading.getBoundingClientRect().top < margin) heading.scrollIntoView({ block: 'start' })
  }, [view])

  useEffect(() => {
    // Cancel goes with the progress card: its keyboard focus moves to "Run again" in the message
    // that takes the card's place (it sits above where Cancel was, so Tab wouldn't reach it)
    if (view.kind !== 'cancelled') return
    const active = document.activeElement
    if (!active || active === document.body || active === document.documentElement || active.id === 'main') {
      runAgainRef.current?.focus()
    }
  }, [view])

  const toggleAbstract = (rank: number, open: boolean) =>
    setExpanded((ranks) => (open ? [...ranks.filter((r) => r !== rank), rank] : ranks.filter((r) => r !== rank)))

  // An agent answer with no papers still shows its summary and researchers
  const showResults = result !== null && (papers.length > 0 || agent !== null)
  const active = activeRefinements(refinement)
  const seconds = result?.metadata?.processing_time

  let status = null
  if (view.kind === 'idle') {
    status = (
      <StateMessage
        icon="fas fa-magnifying-glass"
        title="Start with a search"
        text="Describe the research you are looking for in the box above."
      />
    )
  } else if (view.kind === 'loading') {
    // The card itself sits outside this live region, so its counter isn't read out every second;
    // in agent mode the region announces each step's milestones instead
    status = (
      <span className="sr-only">
        {search.mode === 'agent' ? (timeline.announcement ?? 'The agent is researching your question') : 'Finding papers'}
      </span>
    )
  } else if (view.kind === 'cancelled') {
    status = (
      <StateMessage icon="fas fa-circle-stop" title="Search cancelled" text="Edit your request above, or run it again.">
        <Actions>
          <button ref={runAgainRef} type="button" className="btn btn-ghost" onClick={retry}>
            <Icon name="fas fa-rotate-right" /> Run again
          </button>
        </Actions>
      </StateMessage>
    )
  } else if (view.kind === 'error') {
    const quota = /budget|rate limit/i.test(view.message)
    status = (
      <StateMessage
        icon="fas fa-triangle-exclamation"
        title={quota ? 'The paper database is busy' : "The search didn't work"}
        text={quota ? `${view.message}. Try again later.` : view.message}
        kind="error"
      >
        <Actions>
          <button type="button" className="btn btn-ghost" onClick={retry}>
            <Icon name="fas fa-rotate-right" /> Try again
          </button>
          {search.mode === 'agent' && (
            <button type="button" className="btn btn-ghost" onClick={() => goTo('search')}>
              <Icon name="fas fa-bolt" /> Use fast search instead
            </button>
          )}
        </Actions>
      </StateMessage>
    )
  } else if (view.kind === 'run' && view.state === 'loading') {
    status = <span className="sr-only">Opening your saved answer</span>
  } else if (view.kind === 'run' && view.state === 'missing') {
    status = (
      <StateMessage
        icon="far fa-folder-open"
        title="This saved run is no longer available"
        text="It may have been deleted from your history. Run the search again for a new answer."
      >
        <Actions>{runAgainButton}</Actions>
      </StateMessage>
    )
  } else if (view.kind === 'run' && view.state === 'signed-out') {
    status = (
      <SignInPrompt providers={me?.providers ?? []} title="Sign in to open this saved agent run">
        {runAgainButton}
      </SignInPrompt>
    )
  } else if (view.kind === 'run-error') {
    status = (
      <StateMessage icon="fas fa-triangle-exclamation" title="Couldn't open this saved answer" text={view.message} kind="error">
        <Actions>
          <button type="button" className="btn btn-ghost" onClick={() => setRunAttempt((n) => n + 1)}>
            <Icon name="fas fa-rotate-right" /> Try again
          </button>
          {runAgainButton}
        </Actions>
      </StateMessage>
    )
  } else if (view.kind === 'results' && view.fresh && search.mode === 'agent' && showResults) {
    status = <span className="sr-only">Agent finished: {plural(papers.length, 'paper')}</span>
  } else if (view.kind === 'results' && view.fresh && showResults) {
    // Said even when focus stays where the reader is
    status = <span className="sr-only">Found {plural(papers.length, 'paper')}</span>
  } else if (result && !showResults) {
    status = (
      <StateMessage
        icon="far fa-folder-open"
        title="No papers found"
        text={
          search.mode === 'search' && hasFilters(search)
            ? 'Your filters may be too strict. Try removing some of them.'
            : 'Try describing your topic with different or more general terms.'
        }
      >
        {search.mode === 'search' && (
          <Actions>
            <button type="button" className="btn btn-ghost" onClick={() => goTo('agent')}>
              <Icon name="fas fa-wand-magic-sparkles" /> Try agent mode
            </button>
          </Actions>
        )}
      </StateMessage>
    )
  }

  return (
    <>
      <section className="results-top">
        <div className="container">
          <SearchForm initial={search} compact />
          {papers.length > 0 && <QueryPlan recall={result?.metadata?.recall} />}
        </div>
      </section>

      <section>
        <div className="container">
          <div id="status" aria-live="polite">
            {status}
          </div>
          {view.kind === 'error' && search.mode === 'agent' && hasActivity(timeline) && (
            <details className="timeline-partial">
              <summary>What the agent did before it stopped</summary>
              <TimelineSteps timeline={timeline} stopped />
            </details>
          )}
          {view.kind === 'loading' &&
            (search.mode === 'agent' ? (
              <AgentTimeline key={attempt} timeline={timeline} onCancel={() => cancelRequest.current?.abort()} />
            ) : (
              <LoadingCard key={attempt} onCancel={() => cancelRequest.current?.abort()} />
            ))}
          {view.kind === 'run' && view.state === 'loading' && (
            <div className="skeleton" aria-hidden="true">
              <div className="bar" style={{ width: '70%', height: 18 }} />
              <div className="bar" style={{ width: '45%' }} />
              <div className="bar" style={{ width: '55%' }} />
            </div>
          )}
          {view.kind === 'limited' && (
            <RateLimitState
              error={view.error}
              onRetry={retry}
              onUseFastSearch={search.mode === 'agent' ? () => goTo('search') : undefined}
            />
          )}

          {view.kind === 'results' && view.savedAt !== undefined && (
            <div className="run-note">
              <span className="muted">
                <Icon name="fas fa-clock-rotate-left" /> From your history · {savedDate(view.savedAt)}
              </span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={runAgain}>
                <Icon name="fas fa-rotate-right" /> Run again
              </button>
            </div>
          )}
          {result && showResults && (
            <div id="results">
              {papers.length > 0 && (
                <>
                  <div className="results-meta">
                    <div className="count" id="results-count" ref={countRef} tabIndex={-1}>
                      {shown.length === papers.length
                        ? plural(papers.length, 'paper')
                        : `${shown.length} of ${plural(papers.length, 'paper')}`}
                      {seconds ? (
                        <>
                          {' '}
                          <span className="muted">· found in {Number(seconds).toFixed(1)} s</span>
                        </>
                      ) : null}
                    </div>
                    <div className="toolbar">
                      <label className="sr-only" htmlFor="sort">
                        Sort by
                      </label>
                      <select
                        className="input"
                        id="sort"
                        value={sort}
                        onChange={(e) => setSort(e.target.value as SortOrder)}
                      >
                        {Object.entries(SORT_LABELS).map(([value, label]) => (
                          <option key={value} value={value}>
                            {label}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        id="refine-toggle"
                        aria-expanded={refineOpen}
                        aria-controls="refine-panel"
                        onClick={() => setRefineOpen((open) => !open)}
                      >
                        <Icon name="fas fa-filter" /> Narrow down
                        <span id="refine-count">{active ? ` · ${active}` : ''}</span>
                      </button>
                    </div>
                  </div>
                  <RefinePanel
                    open={refineOpen}
                    value={refinement}
                    types={types}
                    onChange={setRefinement}
                    onClear={() => setRefinement(NO_REFINEMENT)}
                  />
                </>
              )}

              <div
                className={authors.length ? 'results-layout with-side' : 'results-layout'}
                id="results-layout"
                // Without the count row above it, keep the space that row would have left
                style={papers.length ? undefined : { marginTop: 18 }}
              >
                <div>
                  <div id="agent-card">
                    {agent && (
                      <AgentCard
                        summary={result.summary ?? ''}
                        agent={agent}
                        headingRef={papers.length ? undefined : agentHeadingRef}
                        traceOpen={traceOpen}
                        onTraceToggle={setTraceOpen}
                      />
                    )}
                  </div>
                  {papers.length > 0 && (
                    <div className="paper-list" id="paper-list">
                      {shown.length === 0 ? (
                        <StateMessage
                          icon="fas fa-filter-circle-xmark"
                          title="Nothing matches these filters"
                          text="Loosen or clear the filters to see more papers."
                        />
                      ) : (
                        shown.map((paper) => (
                          <PaperCard
                            key={paper.rank}
                            paper={paper}
                            rank={paper.rank}
                            linkState={{ from: 'results' }}
                            defaultAbstractExpanded={expanded.includes(paper.rank)}
                            onAbstractToggle={(open) => toggleAbstract(paper.rank, open)}
                          />
                        ))
                      )}
                    </div>
                  )}
                </div>
                {authors.length > 0 && (
                  <aside id="side">
                    <PeopleCard authors={authors} />
                  </aside>
                )}
              </div>
              {/* An agent answer without papers: below its summary and researchers, at every width,
                  as far below them as the layout's columns are apart */}
              {papers.length === 0 && (
                <div className="paper-list" id="paper-list" style={{ marginTop: 18 }}>
                  <StateMessage
                    icon="far fa-folder-open"
                    title="No papers found"
                    text="Try describing your topic with different or more general terms."
                  />
                </div>
              )}
            </div>
          )}
        </div>
      </section>
    </>
  )
}

/** A centred row of buttons under a state message */
function Actions({ children }: { children: ReactNode }) {
  return (
    <div className="chip-row" style={{ justifyContent: 'center' }}>
      {children}
    </div>
  )
}
