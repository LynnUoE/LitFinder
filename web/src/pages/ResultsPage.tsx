/**
 * /results?q=...&mode=agent|search&from&to&minc&type&oa: runs the search in the URL, shows progress
 * while it runs, then the papers with sorting and narrowing in the browser.
 *
 * In agent mode the steps stream in as the agent takes them (AgentTimeline).
 *
 * The response is cached in sessionStorage under the URL, so reloading the page or coming Back to it
 * shows the same answer without paying for the search again. How the reader left the list (sort,
 * filters, open panels, expanded abstracts) is kept per history entry, so Back brings that back too.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { api, type ApiError } from '../api/client'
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
import { StateMessage } from '../components/StateMessage'
import { plural } from '../lib/format'
import { historyEntryKey, readEntryValue, saveEntryValue } from '../lib/historyEntries'
import { hasFilters, pipelineOptions, resultsUrl, searchFromParams } from '../lib/searchParams'
import {
  STORAGE_KEYS,
  addRecentSearch,
  isPaper,
  isRecord,
  readJson,
  rememberSeen,
  resultCacheKey,
  writeJson,
} from '../lib/storage'
import { useApiEffect } from '../lib/useApiEffect'
import { useDocumentTitle } from '../lib/useDocumentTitle'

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
  /** `fresh` when it just arrived from the server (not from the cache) */
  | { kind: 'results'; result: ResultBody; fresh: boolean }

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

  // Read the cache now, not in an effect: on Back the list is then in the first commit, where
  // ScrollManager restores the reader's offset
  const [view, setView] = useState<View>(() => {
    if (!search.query) return { kind: 'idle' }
    const cached = readJson<ResultBody | null>(cacheKey, null, isResultBody, 'session')
    return cached ? { kind: 'results', result: cached, fresh: false } : { kind: 'loading' }
  })
  // Each attempt sends one request; 0 means none is needed (no query, or the cache answered)
  const [attempt, setAttempt] = useState(() => (view.kind === 'loading' ? 1 : 0))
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
            writeJson(cacheKey, result, 'session')
            addRecentSearch(search.query, search.mode)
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
    // place), unless the reader is busy elsewhere meanwhile, such as typing a new request
    if (view.kind !== 'results' || !view.fresh) return
    const active = document.activeElement
    if (active && active !== document.body && active !== document.documentElement) return
    const heading = countRef.current ?? agentHeadingRef.current
    if (!heading) return
    heading.focus({ preventScroll: true })
    // The answer takes the progress card's place. The agent's timeline can grow past a screen, and
    // a reader who scrolled down to follow it would land in the middle of the list: bring the top
    // of the results back into view, under the sticky header (its scroll-margin-top)
    const margin = parseFloat(getComputedStyle(heading).scrollMarginTop) || 0
    if (heading.getBoundingClientRect().top < margin) heading.scrollIntoView({ block: 'start' })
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
          <button type="button" className="btn btn-ghost" onClick={retry}>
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
  } else if (view.kind === 'results' && view.fresh && search.mode === 'agent' && showResults) {
    status = <span className="sr-only">Agent finished: {plural(papers.length, 'paper')}</span>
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
          {view.kind === 'limited' && (
            <RateLimitState
              error={view.error}
              onRetry={retry}
              onUseFastSearch={search.mode === 'agent' ? () => goTo('search') : undefined}
            />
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
