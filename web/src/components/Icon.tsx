/** A Font Awesome icon, e.g. <Icon name="fas fa-bolt" />. Icons are decorative: the text next to them says it. */
export function Icon({ name }: { name: string }) {
  return <i className={name} aria-hidden="true" />
}
