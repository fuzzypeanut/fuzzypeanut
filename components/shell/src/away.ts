/**
 * Takes the whole page out of sight while a computer that slept asks whether the page may still be shown. Everything
 * stays in the document. The rules are in away.css, because the page's Content-Security-Policy allows no inline style.
 */
const neutral = 'FuzzyPeanut'
/** The page is hidden at once. The text comes only when the answer takes longer, so that nothing flashes. */
const quietFor = 400
const inputs = ['keydown', 'keypress', 'keyup', 'beforeinput', 'paste', 'cut', 'copy', 'drop', 'pointerdown', 'click']
let holders = 0
let bring: (() => void) | undefined
let dialog: HTMLDialogElement
let status: HTMLElement
let title = ''

// Before any application is loaded, so that no listener of theirs is called earlier.
if (typeof window !== 'undefined') {
  for (const name of inputs) window.addEventListener(name, event => {
    if (!holders) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }, true)
  // The status is there, empty, before its text: some screen readers skip one that appears together with its text.
  status = document.createElement('p')
  status.setAttribute('role', 'status')
  dialog = document.createElement('dialog')
  dialog.className = 'fp-away'
  dialog.tabIndex = -1
  dialog.setAttribute('aria-label', 'Checking access')
  dialog.append(status)
  dialog.addEventListener('cancel', event => event.preventDefault())
  dialog.addEventListener('close', () => { if (holders && !dialog.open) raise() })
  document.body.append(dialog)
}

/** Modal, because beside a modal dialog of the application everything else is inert, for a screen reader too. */
function raise(): void {
  if (dialog.open) dialog.close()
  dialog.showModal()
  dialog.focus({preventScroll: true})
}

/** The element of ROOT with the focus, also inside of open shadow roots. */
function focused(root: Document = document): Element | null {
  let element = root.activeElement
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement
  return element
}

function modals(root: Document | ShadowRoot): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('*')].flatMap(element =>
    [...(element.matches('dialog:modal') ? [element] : []), ...(element.shadowRoot ? modals(element.shadowRoot) : [])])
}

/** Whether ELEMENT took the focus. It cannot when it is gone, or when a dialog above it makes it inert. */
function focus(element: Element | null | undefined): boolean {
  if (!(element instanceof HTMLElement) || !element.isConnected || element === document.body) return false
  element.focus({preventScroll: true})
  return focused() === element || element === document.activeElement
}

function focusDialog(open: HTMLElement): boolean {
  const first = [...open.querySelectorAll('[autofocus], button, input, select, textarea, a[href], [tabindex]')]
  if (first.some(focus)) return true
  open.tabIndex = -1
  return focus(open)
}

/** The document in a frame of this origin. Of any other frame only the frame itself can get the focus back. */
function inner(frame: Element | null): Document | null {
  try { return frame instanceof HTMLIFrameElement ? frame.contentDocument : null } catch { return null }
}

function hide(): () => void {
  const active = focused()
  const content = inner(active)
  const within = content && focused(content)
  const selection = window.getSelection()
  const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined
  const scroll = [window.scrollX, window.scrollY] as const
  // An application may name the open document in the title.
  title = document.title
  const titles = new MutationObserver(() => {
    if (document.title !== neutral) { title = document.title; document.title = neutral }
  })
  document.title = neutral
  titles.observe(document.head, {childList: true, subtree: true, characterData: true})
  document.documentElement.dataset.fpAway = ''
  status.textContent = ''
  raise()
  const text = setTimeout(() => { status.textContent = 'Checking your access after a pause. Your work is still here.' }, quietFor)
  // A modal dialog that the application opens now lies above this one and makes it inert.
  const above = new MutationObserver(changes => {
    if (changes.some(({target}) => target !== dialog && target instanceof HTMLDialogElement && target.open)) raise()
  })
  above.observe(document.body, {subtree: true, childList: true, attributes: true, attributeFilter: ['open']})
  // One in a shadow root is not seen by the observer, but it takes the focus.
  const holding = setInterval(() => { if (!dialog.contains(document.activeElement)) raise() }, 250)
  return () => {
    clearTimeout(text)
    clearInterval(holding)
    above.disconnect()
    titles.disconnect()
    document.title = title
    delete document.documentElement.dataset.fpAway
    dialog.close()
    status.textContent = ''
    window.scrollTo(...scroll)
    if (focus(active)) {
      // Elements of a frame belong to the frame's own window, so they are no HTMLElement of this one.
      if (within && within !== content?.body) (within as HTMLElement).focus?.({preventScroll: true})
      if (range?.startContainer.isConnected && active instanceof HTMLElement && active.isContentEditable) {
        selection?.removeAllRanges()
        selection?.addRange(range)
      }
      return
    }
    if (!modals(document).reverse().some(focusDialog)) focus(document.getElementById('content'))
  }
}

/** Each caller gets a function that ends its own request. The page returns when the last one has ended. */
export function putAway(): () => void {
  if (!holders++) bring = hide()
  let ended = false
  return () => {
    if (ended) return
    ended = true
    if (--holders) return
    const back = bring
    bring = undefined
    back?.()
  }
}

/**
 * The page is lost and will be reloaded. Until then nothing of it is in sight, also not what an application put outside of
 * its own place, and no text says that the work is still here. The limit is for a browser that does not reload.
 */
export function stayAway(limit = 5000): void {
  const back = putAway()
  title = neutral
  status.hidden = true
  setTimeout(() => { status.hidden = false; back() }, limit)
}
