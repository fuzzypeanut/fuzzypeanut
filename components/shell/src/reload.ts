/**
 * Reload the page once the application is closed. `closed` ends when the application has finished its teardown, in
 * which it may still store a local draft of unsaved edits. An application that does not finish delays the reload by
 * at most `limit` milliseconds. It is already out of the page by then.
 */
export async function reloadWhenClosed(closed: Promise<unknown>, reload: () => void, limit = 1000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([closed.catch(() => {}), new Promise(resolve => { timer = setTimeout(resolve, limit) })])
  clearTimeout(timer)
  reload()
}
