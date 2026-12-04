import { Route, Routes } from 'react-router'
import { Layout } from './components/Layout'
import { CollectionRoute } from './pages/CollectionPage'
import { CollectionsPage } from './pages/CollectionsPage'
import { HistoryPage } from './pages/HistoryPage'
import { HomePage } from './pages/HomePage'
import { NotFoundPage } from './pages/NotFoundPage'
import { PaperRoute } from './pages/PaperPage'
import { ResultsRoute } from './pages/ResultsPage'
import { SavedPage } from './pages/SavedPage'

export default function App() {
  return (
    <Layout>
      <Routes>
        <Route path="/" element={<HomePage />} />
        {/* Keyed by the history entry, the paper id and the collection id: a new search (or the
            same one again), paper or collection is a fresh page */}
        <Route path="/results" element={<ResultsRoute />} />
        <Route path="/paper" element={<PaperRoute />} />
        <Route path="/saved" element={<SavedPage />} />
        {/* Signed in only; "Page not found" when the server doesn't offer sign-in */}
        <Route path="/collections" element={<CollectionsPage />} />
        <Route path="/collections/:id" element={<CollectionRoute />} />
        <Route path="/history" element={<HistoryPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Layout>
  )
}
