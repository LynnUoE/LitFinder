/** "Researchers to know": the authors an agent answer recommends, beside its papers */
import type { AgentAuthor } from '../api/types'
import { formatNumber } from '../lib/format'
import { Icon } from './Icon'

export function PeopleCard({ authors }: { authors: AgentAuthor[] }) {
  return (
    <div className="side-card">
      <h2>
        <Icon name="fas fa-user-graduate" /> Researchers to know
      </h2>
      {authors.map((author, i) => (
        <div key={`${author.author_id}-${i}`} className="person">
          <div className="person-name">
            <a href={`https://openalex.org/${encodeURIComponent(author.author_id)}`} target="_blank" rel="noopener">
              {author.name}
            </a>
          </div>
          <div className="person-meta">
            {[
              author.institution,
              author.h_index != null ? `h-index ${author.h_index}` : '',
              `${formatNumber(author.citations)} citations`,
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
          <div className="person-reason">{author.reason}</div>
        </div>
      ))}
    </div>
  )
}
