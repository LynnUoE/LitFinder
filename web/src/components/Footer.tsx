import { Icon } from './Icon'
import { ThemeToggle } from './ThemeToggle'

export function Footer() {
  return (
    <footer className="site-footer">
      <div className="container">
        <div className="footer-brand">
          <strong>LitFinder</strong>
          <span>Literature search in plain language</span>
        </div>
        <div className="footer-links">
          <span>
            Paper data from{' '}
            <a href="https://openalex.org" target="_blank" rel="noopener">
              OpenAlex
            </a>
          </span>
          <a href="https://github.com/LynnUoE/LitFinder" target="_blank" rel="noopener">
            <Icon name="fab fa-github" /> Source on GitHub
          </a>
          <ThemeToggle />
        </div>
      </div>
    </footer>
  )
}
