import type { ReactNode } from 'react'
import { useLocation } from 'react-router'
import { AuthErrorNotice } from './AuthErrorNotice'
import { Footer } from './Footer'
import { Header } from './Header'
import { ImportSavedBanner } from './ImportSavedBanner'
import { RouteAnnouncer } from './RouteAnnouncer'
import { ScrollManager } from './ScrollManager'
import { SkipLink } from './SkipLink'

/**
 * The chrome every page shares: skip link, header, <main> and footer, plus scrolling between pages,
 * announcing a new page, a failed sign-in's notice and the offer to import papers saved in this browser
 */
export function Layout({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  return (
    <>
      <ScrollManager />
      <SkipLink />
      <Header />
      <main id="main" tabIndex={-1}>
        <AuthErrorNotice />
        {/* The Saved page shows its own */}
        {pathname !== '/saved' && <ImportSavedBanner />}
        {children}
      </main>
      <RouteAnnouncer />
      <Footer />
    </>
  )
}
