import { Link, NavLink } from 'react-router'
import { useSaved } from '../state/saved'
import { Icon } from './Icon'

export function Header() {
  const { count } = useSaved()
  return (
    <header className="site-header">
      <div className="container">
        <Link className="brand" to="/">
          <span className="brand-mark">
            <Icon name="fas fa-book-open" />
          </span>
          LitFinder
        </Link>
        <nav className="site-nav" aria-label="Main">
          {/* NavLink marks the current page with class="active" and aria-current="page" */}
          <NavLink to="/" end>
            <Icon name="fas fa-magnifying-glass" /> <span className="label">Search</span>
          </NavLink>
          <NavLink to="/saved">
            <Icon name="far fa-bookmark" /> <span className="label">Saved</span>
            {/* Empty when nothing is saved, and CSS hides an empty badge */}
            <span className="nav-count" id="saved-count">
              {count || ''}
            </span>
          </NavLink>
        </nav>
      </div>
    </header>
  )
}
