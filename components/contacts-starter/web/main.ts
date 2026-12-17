import {mount as mountComponent, unmount} from 'svelte'
import Contacts from './Contacts.svelte'

declare const contactsStyles: string

export type Context = {
  organization: string
  signal: AbortSignal
  /** Contextual actions 1.0.0: the Shell draws the actions contributed to one of this application's points. */
  actions?: {mount(element: HTMLElement, options: {point: string; values: () => Readonly<Record<string, string>>}): () => void}
  request<T>(path: string, options?: RequestInit): Promise<T>
}

export async function mount(target: HTMLElement, context: Context) {
  const stylesheet = new CSSStyleSheet()
  stylesheet.replaceSync(contactsStyles)
  const document = target.ownerDocument
  const detach = () => {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(sheet => sheet !== stylesheet)
  }
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, stylesheet]
  try {
    const instance = mountComponent(Contacts, {target, props:{context}})
    return {async unmount() { try { await unmount(instance) } finally { detach() } }}
  } catch (error) {
    detach()
    throw error
  }
}
