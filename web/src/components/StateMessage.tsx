import type { ReactNode } from 'react'
import { Icon } from './Icon'

interface StateMessageProps {
  /** Font Awesome classes, e.g. "far fa-folder-open" */
  icon: string
  title: string
  text?: string
  /** "error" turns the icon red */
  kind?: 'error'
  /** Buttons or links under the text */
  children?: ReactNode
}

/** An empty, error or info state: a big icon, a title, a line of text and optional actions */
export function StateMessage({ icon, title, text, kind, children }: StateMessageProps) {
  return (
    <div className={kind ? `state ${kind}` : 'state'}>
      <Icon name={`${icon} big`} />
      <h2>{title}</h2>
      {text && <p>{text}</p>}
      {children}
    </div>
  )
}
