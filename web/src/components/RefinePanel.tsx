/**
 * "Narrow down": sorting and filtering the returned papers in the browser, without a new search.
 */
import type { Paper } from '../api/types'
import { TYPE_LABELS, yearOf } from '../lib/format'

export type SortOrder = 'relevance' | 'citations' | 'newest' | 'oldest'

export const SORT_LABELS: Record<SortOrder, string> = {
  relevance: 'Best match',
  citations: 'Most cited',
  newest: 'Newest',
  oldest: 'Oldest',
}

/** The panel's fields as typed: numbers stay text until they are read */
export interface Refinement {
  from: string
  minCitations: string
  type: string
  openAccess: boolean
}

export const NO_REFINEMENT: Refinement = { from: '', minCitations: '', type: '', openAccess: false }

/** A ranked paper: `rank` is its position in the server's order */
export type RankedPaper = Paper & { rank: number }

const toInt = (value: string): number => parseInt(value, 10) || 0

/** How many refinements are set (the " · N" on the toggle) */
export function activeRefinements(refinement: Refinement): number {
  return [toInt(refinement.from), toInt(refinement.minCitations), refinement.type, refinement.openAccess].filter(Boolean)
    .length
}

/**
 * The papers that pass the refinement, in the chosen order. A paper without a year is left out once
 * "Published from" is set; dates compare as strings, missing ones as ''.
 */
export function refinePapers(papers: RankedPaper[], refinement: Refinement, sort: SortOrder): RankedPaper[] {
  const from = toInt(refinement.from)
  const minCitations = toInt(refinement.minCitations)
  const date = (paper: Paper) => paper.publication_date || ''
  const sorters: Record<SortOrder, (a: RankedPaper, b: RankedPaper) => number> = {
    relevance: (a, b) => a.rank - b.rank,
    citations: (a, b) => (b.citations || 0) - (a.citations || 0),
    newest: (a, b) => date(b).localeCompare(date(a)),
    oldest: (a, b) => date(a).localeCompare(date(b)),
  }
  return papers
    .filter(
      (paper) =>
        (!from || (parseInt(yearOf(paper), 10) || 0) >= from) &&
        (paper.citations || 0) >= minCitations &&
        (!refinement.type || paper.type === refinement.type) &&
        (!refinement.openAccess || paper.open_access),
    )
    .sort(sorters[sort])
}

/** The publication types among the results that the Type select can offer */
export function typesIn(papers: Paper[]): string[] {
  return [...new Set(papers.map((paper) => paper.type).filter((type): type is string => Boolean(type && Object.hasOwn(TYPE_LABELS, type))))]
}

interface RefinePanelProps {
  open: boolean
  value: Refinement
  /** The types to offer, from the results */
  types: string[]
  onChange: (next: Refinement) => void
  /** Clears the fields; the sort order stays */
  onClear: () => void
}

export function RefinePanel({ open, value, types, onChange, onClear }: RefinePanelProps) {
  return (
    <div className="refine-panel" id="refine-panel" hidden={!open}>
      <div className="field">
        <label className="field-label" htmlFor="refine-from">
          Published from
        </label>
        <input
          className="input"
          type="number"
          id="refine-from"
          placeholder="Any"
          value={value.from}
          onChange={(e) => onChange({ ...value, from: e.target.value })}
        />
      </div>
      <div className="field">
        <label className="field-label" htmlFor="refine-citations">
          Min. citations
        </label>
        <input
          className="input"
          type="number"
          id="refine-citations"
          min={0}
          placeholder="0"
          value={value.minCitations}
          onChange={(e) => onChange({ ...value, minCitations: e.target.value })}
        />
      </div>
      <div className="field">
        <label className="field-label" htmlFor="refine-type">
          Type
        </label>
        <select
          className="input"
          id="refine-type"
          value={value.type}
          onChange={(e) => onChange({ ...value, type: e.target.value })}
        >
          <option value="">Any type</option>
          {types.map((type) => (
            <option key={type} value={type}>
              {TYPE_LABELS[type]}
            </option>
          ))}
        </select>
      </div>
      <label className="check">
        <input
          type="checkbox"
          id="refine-oa"
          checked={value.openAccess}
          onChange={(e) => onChange({ ...value, openAccess: e.target.checked })}
        />{' '}
        Open access only
      </label>
      <button type="button" className="btn btn-ghost btn-sm" id="refine-clear" onClick={onClear}>
        Clear
      </button>
    </div>
  )
}
