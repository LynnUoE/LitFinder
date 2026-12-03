import { useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import type { SearchMode } from '../api/types'
import { HealthBanner, useHealthProblem } from '../components/HealthBanner'
import { Icon } from '../components/Icon'
import { MODE_HELP, SearchForm, type SearchFormHandle } from '../components/SearchForm'
import { resultsUrl } from '../lib/searchParams'
import { STORAGE_KEYS, isRecentSearch, readList, writeJson } from '../lib/storage'
import { useDocumentTitle } from '../lib/useDocumentTitle'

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

export function HomePage() {
  useDocumentTitle('LitFinder · Find research papers')
  const navigate = useNavigate()
  const box = useRef<SearchFormHandle>(null)
  const [mode, setMode] = useState<SearchMode>('search')
  const [recent, setRecent] = useState(() => readList(STORAGE_KEYS.recent, isRecentSearch))
  const health = useHealthProblem()

  const clearRecent = () => {
    writeJson(STORAGE_KEYS.recent, [])
    setRecent([])
  }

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

          {recent.length > 0 && (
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
          )}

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
