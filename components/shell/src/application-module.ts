const retryLimit = 15_000

/**
 * Import an application's frontend, repeating the request while the service is away or busy. The Shell reloads the
 * page during an outage, so a single failed request would otherwise leave the member without the application until
 * they reload the page themselves. `import()` does not tell why it failed, so a plain request asks: a refusal, or a
 * module that arrives but does not run, is final. Browsers may remember a failed import by its address; the fragment
 * gives each attempt its own and is never sent.
 */
export async function importApplication(uri: string, signal: AbortSignal,
    load: (address: string) => Promise<unknown> = address => import(/* @vite-ignore */ address)): Promise<unknown> {
  let delay = 1000
  for (let attempt = 0; ; attempt++) {
    try {
      return await load(attempt ? `${uri}#${attempt}` : uri)
    } catch (failure) {
      const status = await fetch(uri, {signal}).then(response => response.status, () => 0)
      if (signal.aborted) throw failure
      if (status >= 200 && status < 300) {
        // The service is back. One more attempt decides whether the module itself is at fault.
        return load(`${uri}#${attempt + 1}`)
      }
      if (status !== 0 && status !== 429 && status < 500) throw failure
    }
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
      const timer = setTimeout(done, delay)
      signal.addEventListener('abort', done, {once: true})
    })
    signal.throwIfAborted()
    delay = Math.min(delay * 2, retryLimit)
  }
}
