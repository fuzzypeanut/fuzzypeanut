/** Presentation labels for identifiers that have no display name in the current API. */
export function readableLabel(identifier: string): string {
  return identifier.replace(/[-_]+/g, ' ').replace(/^[a-z]/, first => first.toUpperCase())
}

export function organizationLabel(identifier: string): string {
  return readableLabel(identifier.replace(/^org-(?=.)/, ''))
}
