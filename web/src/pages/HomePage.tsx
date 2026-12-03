import { useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { api } from '../api/client'
import type { HistoryEntry, SearchMode } from '../api/types'
import { HealthBanner, useHealthProblem } from '../components/HealthBanner'
import { Icon } from '../components/Icon'
import { MODE_HELP, SearchForm, type SearchFormHandle } from '../components/SearchForm'
import { filterChips, resultsUrl, searchFromHistory } from '../lib/searchParams'
import { STORAGE_KEYS, isRecentSearch, readList, writeJson } from '../lib/storage'
import { useApiEffect } from '../lib/useApiEffect'
import { useDocumentTitle } from '../lib/useDocumentTitle'
import { useAuth } from '../state/auth'

const EXAMPLES: { query: string; mode: SearchMode }[] = [
  { query: 'Speculative decoding to speed up large language model inference', mode: 'search' },
  { query: 'CRISPR base editing and prime editing without double-strand breaks', mode: 'search' },
  { query: 'Microplastic pollution in freshwater ecosystems', mode: 'search' },
  { query: 'Graph neural networks for molecular property prediction', mode: 'search' },
  {
    query: 'Who are the leading researchers on LLM hallucination detection, and what are their key papers?',
    mode: 'agent',
  },
]

/** Recent searches shown on the home page */
const MAX_RECENT = 6

/** The newest distinct searches (by mode, query and filters) of the history's first page */
export function recentFromHistory(entries: HistoryEntry[]): HistoryEntry[] {
  const seen = new Set<string>()
  const recent: HistoryEntry[] = []
  for (const entry of entries) {
    // The server keeps a JSON object; sorting its keys makes equal filters compare equal
    const key = JSON.stringify([entry.mode, entry.query, Object.entries(entry.filters).sort()])
    if (seen.has(key)) continue
    seen.add(key)
    recent.push(entry)
    if (recent.length === MAX_RECENT) break
  }
  return recent
}

export function HomePage() {
  useDocumentTitle('LitFinder · Find research papers')
  const box = useRef<SearchFormHandle>(null)
  const [mode, setMode] = useState<SearchMode>('search')
  const health = useHealthProblem()
  const { me } = useAuth()

  return (
    <>
      <section className="hero">
        <div className="container narrow">
          <h1>
            Find the papers that <span className="grad">actually matter</span>
          </h1>
          <p>
            Describe what you're researching in plain language. LitFinder turns it into focused searches over 300M+
            scholarly works and ranks what it finds by how well each paper matches.
          </p>
        </div>
      </section>

      <section className="home-search">
        <div className="container narrow">
          <SearchForm
            ref={box}
            autoFocus
            onModeChange={setMode}
            notice={health && <HealthBanner problem={health} />}
          />
          <p className="mode-help" id="mode-help">
            {MODE_HELP[mode]}
          </p>

          {/* Once it is known who is signed in: the account's history, else this browser's searches */}
          {me && (me.user ? <AccountRecent key={me.user.id} /> : <BrowserRecent />)}

          <div className="suggestions">
            <h2>Try an example</h2>
            <div className="chip-row" id="examples">
              {EXAMPLES.map((example) => (
                <button
                  key={example.query}
                  type="button"
                  className="chip"
                  onClick={() => box.current?.setQuery(example.query, example.mode)}
                >
                  <Icon name={example.mode === 'agent' ? 'fas fa-wand-magic-sparkles' : 'fas fa-magnifying-glass'} />{' '}
                  {example.query}
                </button>
              ))}
            </div>
          </div>
        </div>
      </section>

      <section className="how">
        <div className="container">
          <h2>How it works</h2>
          <div className="how-grid">
            <div className="how-card">
              <div className="step">1</div>
              <h3>Understands your request</h3>
              <p>
                An LLM reads your description and picks up any constraints you mention, such as a date range.
              </p>
            </div>
            <div className="how-card">
              <div className="step">2</div>
              <h3>Searches by meaning</h3>
              <p>
                OpenAlex's semantic search finds papers across 300M+ works that describe your topic, even in different
                words. The papers those matches cite most often are added too, so the classics aren't missed.
              </p>
            </div>
            <div className="how-card">
              <div className="step">3</div>
              <h3>Ranks by meaning</h3>
              <p>
                A cross-encoder reads every title and abstract against your request. Relevance decides the order, with
                a small boost for well-cited papers so the classics don't get lost.
              </p>
            </div>
          </div>
          <div className="how-agent">
            <Icon name="fas fa-wand-magic-sparkles" />
            <p>
              <strong>Agent mode</strong> lets the LLM run the searches itself: it reads abstracts, follows up on
              promising leads, looks up researchers, and explains why it picked each paper. It's slower but handles
              multi-part questions and "who works on X?" well.
            </p>
          </div>
        </div>
      </section>
    </>
  )
}

/** The searches made in this browser (no account) */
function BrowserRecent() {
  const navigate = useNavigate()
  const [recent, setRecent] = useState(() => readList(STORAGE_KEYS.recent, isRecentSearch))

  const clearRecent = () => {
    writeJson(STORAGE_KEYS.recent, [])
    setRecent([])
  }

  if (recent.length === 0) return null
  return (
    <div className="suggestions" id="recent-block">
      <h2>
        Recent searches{' '}
        <button type="button" className="link-btn" id="clear-recent" onClick={clearRecent}>
          Clear
        </button>
      </h2>
      <div className="chip-row" id="recent-searches">
        {recent.map((r) => (
          <button
            key={r.query}
            type="button"
            className="chip"
            onClick={() => navigate(resultsUrl({ query: r.query, mode: r.mode }))}
          >
            <Icon name="fas fa-clock-rotate-left" /> {r.query}
          </button>
        ))}
      </div>
    </div>
  )
}

/** The signed-in user's newest searches, with their filters; an agent search opens its saved answer */
function AccountRecent() {
  const { handleAuthError } = useAuth()
  const [recent, setRecent] = useState<HistoryEntry[]>([])

  useApiEffect(
    (signal) =>
      api.history.list({ limit: 30 }, signal).then(
        ({ entries }) => setRecent(recentFromHistory(entries)),
        (error: unknown) => {
          // No recent searches then; a 401 signs the page out
          if (!signal.aborted) handleAuthError(error)
        },
      ),
    [handleAuthError],
  )

  if (recent.length === 0) return null
  return (
    <div className="suggestions" id="recent-block">
      <h2>
        Recent searches{' '}
        <Link className="link-btn" to="/history">
          See all
        </Link>
      </h2>
      <div className="chip-row" id="recent-searches">
        {recent.map((entry) => (
          <Link key={entry.id} className="chip" to={resultsUrl(searchFromHistory(entry))}>
            <Icon name={entry.mode === 'agent' ? 'fas fa-wand-magic-sparkles' : 'fas fa-clock-rotate-left'} /> {entry.query}
            {filterChipsText(entry)}
          </Link>
        ))}
      </div>
    </div>
  )
}

/** " · 2019–2024 · Review" after a pipeline search's query */
function filterChipsText(entry: HistoryEntry): string {
  if (entry.mode === 'agent') return ''
  const chips = filterChips(entry.filters)
  return chips.length ? ` · ${chips.join(' · ')}` : ''
}
