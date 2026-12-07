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
      {/* The hero and the search box share a backdrop */}
      <div className="home-top">
        <section className="hero">
          <div className="container narrow">
            <p className="eyebrow">
              <Icon name="fas fa-book-open" /> Literature search in plain language
            </p>
            <h1>
              Find the papers that <em>actually matter</em>
            </h1>
            <p className="lede">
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
              <div className="example-list" id="examples">
                {EXAMPLES.map((example) => (
                  <button
                    key={example.query}
                    type="button"
                    className={example.mode === 'agent' ? 'example agent' : 'example'}
                    // The icon's meaning, for a pointer and as the button's description
                    title={example.mode === 'agent' ? 'Switches the box to Agent mode' : undefined}
                    onClick={() => box.current?.setQuery(example.query, example.mode)}
                  >
                    <Icon name={example.mode === 'agent' ? 'fas fa-wand-magic-sparkles' : 'fas fa-magnifying-glass'} />
                    <span>{example.query}</span>
                    <Icon name="fas fa-arrow-up go" />
                  </button>
                ))}
              </div>
            </div>
          </div>
        </section>
      </div>

      <section className="how" aria-labelledby="how-title">
        <div className="container">
          <div className="section-head">
            <h2 id="how-title">How it works</h2>
            <p>Two ways to search the same index. Switch between them under the search box.</p>
          </div>

          <div className="modes">
            <article className="mode-card">
              <div className="mode-head">
                <span className="mode-icon">
                  <Icon name="fas fa-bolt" />
                </span>
                <h3>Search</h3>
                <span className="mode-tag">About 5 s</span>
              </div>
              <p className="mode-intro">A fixed pipeline of three steps: fast and predictable.</p>
              <ol className="mode-steps">
                <li>
                  <h4>Understands your request</h4>
                  <p>An LLM reads your description and picks up any constraints you mention, such as a date range.</p>
                </li>
                <li>
                  <h4>Searches by meaning</h4>
                  <p>
                    OpenAlex's semantic search finds papers across 300M+ works that describe your topic, even in
                    different words. The papers those matches cite most often are added too, so the classics aren't
                    missed.
                  </p>
                </li>
                <li>
                  <h4>Ranks by meaning</h4>
                  <p>
                    A cross-encoder reads every title and abstract against your request. Relevance decides the order,
                    with a small boost for well-cited papers so the classics don't get lost.
                  </p>
                </li>
              </ol>
              <p className="mode-best">
                <strong>Best for</strong> a topic you can describe in a sentence or two.
              </p>
            </article>

            <article className="mode-card agent">
              <div className="mode-head">
                <span className="mode-icon">
                  <Icon name="fas fa-wand-magic-sparkles" />
                </span>
                <h3>Agent</h3>
                <span className="mode-tag">20–60 s</span>
              </div>
              <p className="mode-intro">The LLM decides what to look up next, and you watch each step as it happens.</p>
              <ol className="mode-steps">
                <li>
                  <h4>Runs the searches itself</h4>
                  <p>It writes its own queries and chooses which tool to call: papers, a single paper, or authors.</p>
                </li>
                <li>
                  <h4>Reads and follows leads</h4>
                  <p>It reads abstracts and follows up on the promising ones instead of stopping at the first list.</p>
                </li>
                <li>
                  <h4>Looks up researchers</h4>
                  <p>For "who works on X?" it finds the people behind the papers, and what else they have written.</p>
                </li>
                <li>
                  <h4>Explains each pick</h4>
                  <p>The answer opens with a short summary, and every paper says why it was chosen.</p>
                </li>
              </ol>
              <p className="mode-best">
                <strong>Best for</strong> multi-part questions and "who works on X?".
              </p>
            </article>
          </div>

          <div className="facts">
            <div className="fact">
              <h3>300M+ scholarly works</h3>
              <p>
                Paper data comes from{' '}
                <a href="https://openalex.org" target="_blank" rel="noopener">
                  OpenAlex
                </a>
                , an open index of research from every field.
              </p>
            </div>
            <div className="fact">
              {me?.user ? (
                <>
                  <h3>Kept in your account</h3>
                  <p>Papers you save, your collections and your search history are there wherever you sign in.</p>
                </>
              ) : (
                <>
                  <h3>No account needed</h3>
                  <p>
                    Search freely; papers you save stay in this browser.
                    {me?.accounts_enabled && ' Sign in to keep them in collections, along with your search history.'}
                  </p>
                </>
              )}
            </div>
            <div className="fact">
              <h3>Open source</h3>
              <p>
                Flask, React and PostgreSQL, with the agent's steps streamed live. The code is{' '}
                <a href="https://github.com/LynnUoE/LitFinder" target="_blank" rel="noopener">
                  on GitHub
                </a>
                .
              </p>
            </div>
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
