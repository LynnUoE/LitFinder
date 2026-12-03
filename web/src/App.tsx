import { Route, Routes } from 'react-router'
import { Layout } from './components/Layout'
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
        {/* Keyed by the history entry and the paper id: a new search (or the same one again) or paper is a fresh page */}
        <Route path="/results" element={<ResultsRoute />} />
        <Route path="/paper" element={<PaperRoute />} />
        <Route path="/saved" element={<SavedPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Layout>
  )
}
