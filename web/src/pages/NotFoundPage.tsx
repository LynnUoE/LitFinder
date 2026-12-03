import { Link } from 'react-router'
import { Icon } from '../components/Icon'
import { StateMessage } from '../components/StateMessage'
import { useDocumentTitle } from '../lib/useDocumentTitle'

export function NotFoundPage() {
  useDocumentTitle('Page not found · LitFinder')
  return (
    <div className="container" style={{ paddingTop: 22 }}>
      <StateMessage
        icon="far fa-folder-open"
        title="Page not found"
        text="There's no page at this address. Check the link, or start a new search."
      >
        <Link className="btn btn-ghost" to="/">
          <Icon name="fas fa-magnifying-glass" /> New search
        </Link>
      </StateMessage>
    </div>
  )
}
