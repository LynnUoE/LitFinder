import type { CSSProperties } from 'react'

/** A Font Awesome icon, e.g. <Icon name="fas fa-bolt" />. Icons are decorative: the text next to them says it. */
export function Icon({ name, style }: { name: string; style?: CSSProperties }) {
  return <i className={name} style={style} aria-hidden="true" />
}
