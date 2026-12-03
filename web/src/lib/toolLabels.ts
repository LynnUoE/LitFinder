/**
 * Readable labels for the agent's tool calls, for the live timeline: "Search papers "..." · 2020–2024
 * · most cited" instead of search_papers({...}). Arguments the model got wrong still get a label.
 */

export interface ToolCallLabel {
  /** Font Awesome classes */
  icon: string
  label: string
  /** The search's year range and order, when it set them, e.g. "2020–2024 · most cited" */
  detail: string | null
}

const SORT_LABELS: Record<string, string> = { citations: 'most cited', recent: 'newest' }

function text(args: Record<string, unknown> | null, key: string): string | null {
  const value = args?.[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function year(args: Record<string, unknown> | null, key: string): number | null {
  const value = args?.[key]
  if (typeof value === 'number' && Number.isInteger(value)) return value
  return typeof value === 'string' && /^\d{4}$/.test(value) ? Number(value) : null
}

function yearRange(from: number | null, to: number | null): string | null {
  if (from !== null && to !== null) return from === to ? String(from) : `${from}–${to}`
  if (from !== null) return `since ${from}`
  if (to !== null) return `until ${to}`
  return null
}

/** The icon, label and detail for one call; `args` is the parsed JSON, or the raw string when it wasn't JSON */
export function describeToolCall(tool: string, args: unknown): ToolCallLabel {
  const fields = typeof args === 'object' && args !== null && !Array.isArray(args) ? (args as Record<string, unknown>) : null
  switch (tool) {
    case 'search_papers': {
      const query = text(fields, 'query')
      const sort = text(fields, 'sort')
      const order = sort && Object.hasOwn(SORT_LABELS, sort) ? SORT_LABELS[sort] : null
      const detail = [yearRange(year(fields, 'from_year'), year(fields, 'to_year')), order].filter(Boolean).join(' · ')
      return {
        icon: 'fas fa-magnifying-glass',
        label: query ? `Search papers "${query}"` : 'Search papers',
        detail: detail || null,
      }
    }
    case 'get_paper': {
      const id = text(fields, 'paper_id')
      return { icon: 'far fa-file-lines', label: id ? `Read paper ${id}` : 'Read a paper', detail: null }
    }
    case 'search_authors': {
      const name = text(fields, 'name')
      return { icon: 'fas fa-user-graduate', label: name ? `Find researchers "${name}"` : 'Find researchers', detail: null }
    }
    case 'get_author_papers': {
      const id = text(fields, 'author_id')
      return { icon: 'fas fa-list', label: id ? `List papers by ${id}` : "List a researcher's papers", detail: null }
    }
    default:
      return { icon: 'fas fa-screwdriver-wrench', label: tool || 'Unknown tool', detail: null }
  }
}
