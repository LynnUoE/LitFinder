import { Link, NavLink } from 'react-router'
import { useAuth } from '../state/auth'
import { useSaved } from '../state/saved'
import { AccountArea } from './AccountMenu'
import { Icon } from './Icon'

export function Header() {
  const { count, ready } = useSaved()
  const { me } = useAuth()
  return (
    // Signed in, the header holds four page links and the account menu: CSS makes room for them
    <header className={me?.user ? 'site-header signed-in' : 'site-header'}>
      <div className="container">
        <Link className="brand" to="/">
          <span className="brand-mark">
            <Icon name="fas fa-book-open" />
          </span>
          <span className="brand-name">LitFinder</span>
        </Link>
        <div className="header-right">
          <nav className="site-nav" aria-label="Main">
            {/* NavLink marks the current page with class="active" and aria-current="page" */}
            <NavLink to="/" end>
              <Icon name="fas fa-magnifying-glass" /> <span className="label">Search</span>
            </NavLink>
            <NavLink to="/saved">
              <Icon name="far fa-bookmark" /> <span className="label">Saved</span>
              {/* Empty when nothing is saved (or not known yet), and CSS hides an empty badge */}
              <span className="nav-count" id="saved-count">
                {(ready && count) || ''}
              </span>
            </NavLink>
            {me?.user && (
              <>
                <NavLink to="/collections">
                  <Icon name="far fa-folder" /> <span className="label">Collections</span>
                </NavLink>
                <NavLink to="/history">
                  <Icon name="fas fa-clock-rotate-left" /> <span className="label">History</span>
                </NavLink>
              </>
            )}
          </nav>
          <AccountArea />
        </div>
      </div>
    </header>
  )
}
