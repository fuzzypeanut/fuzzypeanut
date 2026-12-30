<script lang="ts">
  // The dialog in which a member chooses content of another application (contracts/content-picker-v1.md).
  import {onMount} from 'svelte'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import type {ApplicationModule, MountContext, MountHandle} from '../../sdk-typescript/src/index'
  import {contentInterface, contentMajor, readChoice, type ContentChoice} from './content-picker'

  let {signal, find, closing, done}: {
    /** Ends with the application that asked. */
    signal: AbortSignal
    /** The provider, read now. Undefined when this member can no longer use it. */
    find: (signal: AbortSignal) => Promise<{
      name: string
      load: () => Promise<ApplicationModule>
      context: Omit<MountContext, 'location' | 'signal' | 'navigate'>
    } | undefined>
    /** Receives the teardown of the provider. */
    closing: (ended: Promise<unknown>) => void
    done: (choice: ContentChoice | null) => void
  } = $props()

  const id = $props.id()
  let dialog: HTMLDialogElement
  let place: HTMLElement
  let title = $state('Choose content')
  let phase = $state<'loading' | 'ready' | 'unavailable' | 'failed'>('loading')
  let mounted: MountHandle | undefined
  let host: HTMLElement | undefined
  let acted = false
  let ended = false
  const controller = new AbortController()

  function withdraw() {
    controller.abort()
    host?.remove()
    const handle = mounted
    mounted = undefined
    if (handle) closing(Promise.resolve().then(() => handle.unmount()))
  }
  function finish(choice: ContentChoice | null) {
    if (ended) return
    ended = true
    withdraw()
    if (dialog.open) dialog.close()
    done(choice)
  }
  function fail() {
    withdraw()
    phase = 'failed'
    // The focus can have been in the application that is gone now.
    if (!dialog.contains(document.activeElement)) dialog.querySelector<HTMLElement>('header button')?.focus()
  }
  function choose(value: unknown) {
    // Without an action of the member in this dialog, the application decided and not the member.
    if (ended || controller.signal.aborted || !acted) return
    const choice = readChoice(value)
    if (choice) return finish(choice)
    fail()
  }

  async function start() {
    try {
      const provider = await find(controller.signal)
      if (controller.signal.aborted) return
      if (!provider) {phase = 'unavailable'; return}
      title = 'Choose content from ' + provider.name
      const module = await provider.load()
      if (controller.signal.aborted) return
      host = document.createElement('div')
      host.className = 'fp-app-host'
      place.append(host)
      const handle = await module.mount(host, {
        ...provider.context, location: '/content-picker', signal: controller.signal, navigate: () => false,
        contentPicker: Object.freeze({interface: contentInterface, major: contentMajor, choose,
          cancel: () => { if (!controller.signal.aborted) finish(null) }}),
      })
      if (typeof handle?.unmount !== 'function') throw new TypeError('Missing unmount callback')
      if (controller.signal.aborted) closing(Promise.resolve().then(() => handle.unmount()))
      else {mounted = handle; phase = 'ready'}
    } catch {
      if (!controller.signal.aborted) fail()
    }
  }

  onMount(() => {
    const opener = document.activeElement
    const stop = () => finish(null)
    signal.addEventListener('abort', stop, {once: true})
    // Before the application sees them, so that it can neither hide nor forge them.
    const action = (event: Event) => { if (event.isTrusted && event.target instanceof Node && place.contains(event.target)) acted = true }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return
      event.preventDefault()
      event.stopImmediatePropagation()
      finish(null)
    }
    dialog.addEventListener('click', action, true)
    dialog.addEventListener('keydown', action, true)
    window.addEventListener('keydown', escape, true)
    dialog.showModal()
    if (signal.aborted) stop()
    else void start()
    return () => {
      window.removeEventListener('keydown', escape, true)
      signal.removeEventListener('abort', stop)
      finish(null)
      const active = document.activeElement
      if (opener instanceof HTMLElement && opener.isConnected && (!active || active === document.body)) opener.focus()
    }
  })
</script>

<dialog class="fp-dialog" bind:this={dialog} aria-labelledby={id} onclose={() => finish(null)}>
  <header><h2 id={id}>{title}</h2><Button onclick={() => finish(null)}>Close</Button></header>
  {#if phase === 'loading'}<Status kind="loading">Loading…</Status>
  {:else if phase === 'unavailable'}<Status kind="error">This application is no longer available.</Status>
  {:else if phase === 'failed'}<Status kind="error">The application could not offer its content.</Status>{/if}
  <div class="fp-app-root" bind:this={place}></div>
</dialog>

<style>
  dialog { inline-size: min(60rem, calc(100% - 2rem)); max-inline-size: none; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 1rem; margin-block-end: 1rem; }
  h2 { margin: 0; overflow-wrap: anywhere; }
</style>
