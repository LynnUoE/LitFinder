import type { ReactNode } from 'react'
import { Footer } from './Footer'
import { Header } from './Header'
import { ScrollManager } from './ScrollManager'
import { SkipLink } from './SkipLink'

/** The chrome every page shares: skip link, header, <main> and footer, plus scrolling between pages */
export function Layout({ children }: { children: ReactNode }) {
  return (
    <>
      <ScrollManager />
      <SkipLink />
      <Header />
      <main id="main" tabIndex={-1}>
        {children}
      </main>
      <Footer />
    </>
  )
}
