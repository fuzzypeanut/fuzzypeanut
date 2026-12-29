/**
 * Takes the whole page out of sight for the moment in which a computer that slept asks whether it may still be shown.
 * Everything stays in the document. The rules are in away.css, because the page's Content-Security-Policy allows no
 * inline style.
 */
const inputs = ['keydown', 'keypress', 'keyup', 'beforeinput', 'paste', 'cut', 'copy', 'drop', 'pointerdown', 'click']
let holders = 0
let bring: (() => void) | undefined

// Before any application is loaded, so that no listener of theirs is called earlier.
if (typeof window !== 'undefined') for (const name of inputs) window.addEventListener(name, event => {
  if (!holders) return
  event.preventDefault()
  event.stopImmediatePropagation()
}, true)

function hide(): () => void {
  const note = document.createElement('div')
  note.className = 'fp-away'
  note.setAttribute('role', 'status')
  const active = document.activeElement
  const selection = window.getSelection()
  const range = selection?.rangeCount ? selection.getRangeAt(0) : undefined
  const scroll = [window.scrollX, window.scrollY] as const
  document.documentElement.dataset.fpAway = ''
  document.body.append(note)
  note.textContent = 'Checking your access…'
  return () => {
    delete document.documentElement.dataset.fpAway
    note.remove()
    window.scrollTo(...scroll)
    if (document.activeElement === active || !(active instanceof HTMLElement) || !active.isConnected) return
    active.focus({preventScroll: true})
    if (range?.startContainer.isConnected && active.isContentEditable) {
      selection?.removeAllRanges()
      selection?.addRange(range)
    }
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
    bring?.()
    bring = undefined
  }
}
