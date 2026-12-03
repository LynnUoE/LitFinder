import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import App from './App'
import { SavedProvider } from './state/saved'
import { ToastProvider } from './state/toast'
import './styles/app.css'

const root = document.getElementById('root')
if (!root) throw new Error('index.html has no #root element')

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <ToastProvider>
        <SavedProvider>
          <App />
        </SavedProvider>
      </ToastProvider>
    </BrowserRouter>
  </StrictMode>,
)
