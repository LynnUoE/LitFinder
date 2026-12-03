/**
 * The search box on the home and results pages: the request, Search/Agent mode, and the pipeline
 * filters. Submitting opens /results with the search in the URL.
 */
import {
  Fragment,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react'
import { useLocation, useNavigate } from 'react-router'
import type { SearchMode } from '../api/types'
import { TYPE_LABELS } from '../lib/format'
import { resultsUrl, type Search } from '../lib/searchParams'
import { Icon } from './Icon'

export const MODE_HELP: Record<SearchMode, string> = {
  search:
    'Fast: finds papers by meaning, adds the key papers they cite, then ranks everything against your request. Usually about 5 seconds.',
  agent:
    'Thorough: the LLM runs the searches itself, reads abstracts and explains each pick. Takes 20-60 seconds; filters are set by what you write.',
}

const THIS_YEAR = new Date().getFullYear()
const MOD_KEY = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl'

export interface SearchFormHandle {
  /** Fill the box (and switch mode, if given) without searching, then focus it */
  setQuery(text: string, mode?: SearchMode): void
}

interface SearchFormProps {
  /** The search to prefill (the results page passes the one in its URL) */
  initial?: Partial<Search>
  /** The one-line box on the results page, where plain Enter searches */
  compact?: boolean
  autoFocus?: boolean
  onModeChange?: (mode: SearchMode) => void
  /** Shown under the box until the visitor types while it shows (the home page's server status) */
  notice?: ReactNode
  ref?: Ref<SearchFormHandle>
}

/** A filter field's value as a number; empty, 0 and junk read as "not set", as before */
const toInt = (value: string): number | null => parseInt(value, 10) || null

export function SearchForm({ initial = {}, compact = false, autoFocus, onModeChange, notice, ref }: SearchFormProps) {
  const navigate = useNavigate()
  const location = useLocation()
  const form = useRef<HTMLFormElement>(null)
  const textarea = useRef<HTMLTextAreaElement>(null)

  const [query, setQueryText] = useState(initial.query ?? '')
  const [mode, setModeState] = useState<SearchMode>(initial.mode ?? 'search')
  const [fromYear, setFromYear] = useState(initial.fromYear ? String(initial.fromYear) : '')
  const [toYear, setToYear] = useState(initial.toYear ? String(initial.toYear) : '')
  const [minCitations, setMinCitations] = useState(initial.minCitations ? String(initial.minCitations) : '')
  // A type the select doesn't offer reads as "Any type", as the browser's own select would
  const [type, setType] = useState(initial.type && Object.hasOwn(TYPE_LABELS, initial.type) ? initial.type : '')
  const [openAccess, setOpenAccess] = useState(Boolean(initial.openAccess))
  const [filtersOpen, setFiltersOpen] = useState(false)
  // `id` changes on every failed submit, so a repeated message is new alert content and is announced again
  const [error, setError] = useState<{ message: string; id: number } | null>(null)
  const [noticeDismissed, setNoticeDismissed] = useState(false)

  const search: Search = {
    query: query.trim(),
    mode,
    fromYear: toInt(fromYear),
    toYear: toInt(toYear),
    minCitations: toInt(minCitations),
    type,
    openAccess,
  }
  const activeFilters = [search.fromYear, search.toYear, search.minCitations, search.type, search.openAccess].filter(
    Boolean,
  ).length

  const changeMode = (next: SearchMode) => {
    setModeState(next)
    if (next === 'agent') setFiltersOpen(false)
    onModeChange?.(next)
  }

  useImperativeHandle(ref, () => ({
    setQuery(text, nextMode) {
      setQueryText(text)
      if (nextMode) changeMode(nextMode)
      textarea.current?.focus()
    },
  }))

  // The box grows with its text (CSS caps it at 220px)
  useLayoutEffect(() => {
    const box = textarea.current
    if (!box) return
    box.style.height = 'auto'
    box.style.height = `${box.scrollHeight}px`
  }, [query])

  const showError = (message: string) => setError((shown) => ({ message, id: (shown?.id ?? 0) + 1 }))

  const onType = (event: ChangeEvent<HTMLTextAreaElement>) => {
    setQueryText(event.target.value)
    setError(null)
    // Only typing while the notice shows hides it; a notice that arrives later still appears
    if (notice) setNoticeDismissed(true)
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter') return
    // An Enter that confirms an IME candidate (Chinese, Japanese, ...) never searches. Safari sends
    // that keydown after compositionend, with isComposing false but keyCode 229.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.metaKey || event.ctrlKey || (compact && !event.shiftKey)) {
      event.preventDefault()
      form.current?.requestSubmit()
    }
  }

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (search.query.length < 3) {
      showError('Describe what you are looking for in a few words first.')
      textarea.current?.focus()
      return
    }
    if (search.fromYear && search.toYear && search.fromYear > search.toYear) {
      showError('"From year" is after "To year".')
      return
    }
    const url = resultsUrl(search)
    // The search on screen again replaces the entry instead of adding a copy, as reloading the page
    // did; the results page then starts afresh (cached answer, or a new search after a failure)
    navigate(url, { replace: url === location.pathname + location.search })
  }

  return (
    <form ref={form} className="search-box" id="search-form" noValidate onSubmit={onSubmit}>
      <label className="sr-only" htmlFor="query">
        Describe the research you're looking for
      </label>
      <textarea
        ref={textarea}
        id="query"
        name="q"
        rows={compact ? 1 : 2}
        maxLength={1000}
        placeholder="e.g. Recent work on speculative decoding to speed up LLM inference"
        value={query}
        autoFocus={autoFocus}
        onChange={onType}
        onKeyDown={onKeyDown}
      />
      <div className="search-box-bar">
        <div className="search-box-left">
          <div className="segmented" role="group" aria-label="Search mode">
            <button type="button" data-mode="search" aria-pressed={mode === 'search'} onClick={() => changeMode('search')}>
              <Icon name="fas fa-bolt" /> Search
            </button>
            <button type="button" data-mode="agent" aria-pressed={mode === 'agent'} onClick={() => changeMode('agent')}>
              <Icon name="fas fa-wand-magic-sparkles" /> Agent
            </button>
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            id="filters-toggle"
            aria-expanded={filtersOpen}
            aria-controls="filters-panel"
            disabled={mode === 'agent'}
            onClick={() => setFiltersOpen((open) => !open)}
          >
            <Icon name="fas fa-sliders" /> Filters<span id="filters-active">{activeFilters ? ` · ${activeFilters}` : ''}</span>
          </button>
        </div>
        <div className="search-box-left">
          <span className="kbd-hint">
            <kbd>{MOD_KEY}</kbd> <kbd>Enter</kbd>
          </span>
          <button type="submit" className="btn btn-primary">
            <Icon name="fas fa-magnifying-glass" /> Search
          </button>
        </div>
      </div>
      <div className="filters-panel" id="filters-panel" hidden={!filtersOpen}>
        <div>
          <label className="field-label" htmlFor="from-year">
            From year
          </label>
          <input
            className="input"
            type="number"
            id="from-year"
            min={1800}
            max={THIS_YEAR}
            placeholder="Any"
            value={fromYear}
            onChange={(e) => setFromYear(e.target.value)}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="to-year">
            To year
          </label>
          <input
            className="input"
            type="number"
            id="to-year"
            min={1800}
            max={THIS_YEAR}
            placeholder={String(THIS_YEAR)}
            value={toYear}
            onChange={(e) => setToYear(e.target.value)}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="min-citations">
            Min. citations
          </label>
          <input
            className="input"
            type="number"
            id="min-citations"
            min={0}
            placeholder="0"
            value={minCitations}
            onChange={(e) => setMinCitations(e.target.value)}
          />
        </div>
        <div>
          <label className="field-label" htmlFor="pub-type">
            Type
          </label>
          <select className="input" id="pub-type" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">Any type</option>
            {Object.entries(TYPE_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <label className="check">
          <input type="checkbox" id="open-access" checked={openAccess} onChange={(e) => setOpenAccess(e.target.checked)} />{' '}
          Open access only
        </label>
        <p className="filters-note">
          Agent mode ignores these filters; mention years or other limits in your request instead.
        </p>
      </div>
      <div className="form-error" id="form-error" role="alert" hidden={!error}>
        {error && (
          <Fragment key={error.id}>
            <Icon name="fas fa-circle-exclamation" />
            <span>{error.message}</span>
          </Fragment>
        )}
      </div>
      {notice && <div hidden={Boolean(error) || noticeDismissed}>{notice}</div>}
    </form>
  )
}
