import { Icon } from './Icon'

export function Footer() {
  return (
    <footer className="site-footer">
      <div className="container">
        <span>
          Paper data from{' '}
          <a href="https://openalex.org" target="_blank" rel="noopener">
            OpenAlex
          </a>
        </span>
        <a href="https://github.com/LynnUoE/LitFinder" target="_blank" rel="noopener">
          <Icon name="fab fa-github" /> Source on GitHub
        </a>
      </div>
    </footer>
  )
}
