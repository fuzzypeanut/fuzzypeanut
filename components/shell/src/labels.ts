/** Presentation labels for identifiers that have no display name in the current API. */
export function readableLabel(identifier: string): string {
  return identifier.replace(/[-_]+/g, ' ').replace(/^[a-z]/, first => first.toUpperCase())
}

/** What an interface of the platform gives to members, as the beginning of a sentence. */
export function interfaceLabel(id: string): string {
  return {'fp.ai.text-generation': 'Text assistance', 'fp.content.provider': 'Content from other applications',
    'fp.mail.receiver': 'Passing mail to other applications'}[id] ?? id
}

export function organizationLabel(identifier: string): string {
  return readableLabel(identifier.replace(/^org-(?=.)/, ''))
}
