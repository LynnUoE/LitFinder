/**
 * What the pipeline searched OpenAlex with (the response's metadata.recall), as a row of chips.
 * Renders nothing when there is nothing to show, e.g. for agent answers.
 */
import type { ReactNode } from 'react'
import type { RecallPlan } from '../api/types'
import { Icon } from './Icon'

export function QueryPlan({ recall }: { recall: RecallPlan | null | undefined }) {
  const chips: { key: string; content: ReactNode }[] = []
  if (recall) {
    if (recall.semantic_query) {
      chips.push({
        key: 'semantic',
        content: (
          <>
            <Icon name="fas fa-brain" /> Semantic search on your request
          </>
        ),
      })
    }
    ;(recall.queries || []).forEach((query, i) => chips.push({ key: `query-${i}`, content: query }))
    if (recall.citation_expansion) {
      chips.push({
        key: 'citations',
        content: (
          <>
            <Icon name="fas fa-diagram-project" /> + papers the best matches cite most
          </>
        ),
      })
    }
  }
  if (chips.length === 0) return null

  return (
    <div className="query-plan" id="query-plan">
      <span>
        <Icon name="fas fa-magnifying-glass" /> Searched OpenAlex with
      </span>
      {chips.map((chip) => (
        <span key={chip.key} className="chip chip-static">
          {chip.content}
        </span>
      ))}
    </div>
  )
}
