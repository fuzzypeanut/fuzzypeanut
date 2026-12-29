<script lang="ts">
  import ThemeFields from './ThemeFields.svelte'
  import {appearance, ApiError} from '../../sdk-typescript/src/index'
  import InheritancePreview from './InheritancePreview.svelte'
  import {confirmedWrite, UnconfirmedWrite} from './confirmed-write'
  import Button from '../../design-system/src/Button.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import {defaultTheme, parseTheme, type Theme} from '../../design-system/src/theme'

  let {organization, single, signIn}: {organization: string; single: boolean; signIn: boolean} = $props()
  let current = $state<appearance.ServerAppearance | null>(null)
  let draft = $state<Theme>(structuredClone(defaultTheme))
  let allowOverrides = $state(true)
  let busy = $state(false)
  let error = $state('')
  let notice = $state('')
  let lifecycle: AbortController
  let attempt: {body: string; revision: number; id: string} | undefined
  // An earlier save may be stored, so a conflict need not come from another administrator. Loading the settings answers it.
  let unconfirmed = false

  function display(result: appearance.ServerAppearance) {
    current = result
    draft = structuredClone(result.appearance?.branding ?? defaultTheme)
    allowOverrides = result.appearance?.allowOverrides ?? true
    attempt = undefined
    unconfirmed = false
  }

  function denied(failure: unknown) {
    return (failure instanceof ApiError || failure instanceof UnconfirmedWrite) && (failure.status === 401 || failure.status === 403)
  }

  async function load(org: string, signal: AbortSignal) {
    current = null
    error = ''
    notice = ''
    busy = true
    try {
      const result = await appearance.readServerAppearance({organization: org}, {signal})
      if (!signal.aborted) display(result)
    } catch (failure) {
      if (!signal.aborted) error = denied(failure)
        ? 'You need permission to manage server settings.'
        : 'Server settings could not be loaded.'
    } finally { if (!signal.aborted) busy = false }
  }

  $effect(() => {
    const controller = lifecycle = new AbortController()
    if (organization) void load(organization, controller.signal)
    return () => controller.abort()
  })

  async function save(clear: boolean) {
    if (!current || busy) return
    const {signal} = lifecycle
    const org = organization
    error = ''
    notice = ''
    let body: appearance.ServerPolicy
    try { body = clear ? null : {branding: parseTheme(draft), allowOverrides} }
    catch (failure) {
      error = failure instanceof Error ? failure.message : 'Check the theme colors and name.'
      return
    }
    const serialized = JSON.stringify(body)
    if (!attempt || attempt.body !== serialized || attempt.revision !== current.revision) {
      attempt = {body: serialized, revision: current.revision, id: crypto.randomUUID()}
    }
    busy = true
    try {
      const command = {organization: org, body, ifMatch: '"' + attempt.revision + '"', idempotencyKey: attempt.id}
      const result = await confirmedWrite(() => appearance.updateServerAppearance(command, {signal}), signal,
        {open: unconfirmed})
      if (signal.aborted) return
      display(result)
      notice = clear ? 'Server theme cleared.' : 'Server theme saved.'
    } catch (failure) {
      if (signal.aborted) return
      const open = failure instanceof UnconfirmedWrite
      if (open) unconfirmed = true
      if (denied(failure)) {
        current = null
        error = (open ? 'Could not confirm the change. ' : '') + 'You need permission to manage server settings.'
      } else if ((open || failure instanceof ApiError) && failure.status === 409) {
        await load(org, signal)
        if (!signal.aborted && current) error = open ? 'Could not confirm the change. Review the latest settings before saving.'
          : 'Another administrator changed the theme. Review the latest settings before saving.'
      } else error = 'Could not confirm the change. Retry to check the result.'
    } finally { if (!signal.aborted) busy = false }
  }
</script>

<PageHeader title="Server settings" description={single
  ? 'New workspaces inherit the server defaults. You can set separate choices for this workspace below.'
  : 'These settings apply to everyone on this server.'} />
{#if current}<InheritancePreview {organization} {signIn} />{/if}
<section class="fp-panel" aria-label="Core settings">
  <h2>Theme and font</h2>
  {#if error}<Status kind="error">{error}</Status>{/if}
  {#if notice}<Status kind="success">{notice}</Status>{/if}
  {#if current}
    <p class="fp-hint">{current.appearance ? 'Current server theme · ' + current.appearance.branding.name : 'No server theme is set.'}</p>
    <form class="fp-form" onsubmit={event => {event.preventDefault(); void save(false)}}>
      <ThemeFields bind:draft disabled={busy} fontLabel="Server font" />
      <label><input type="checkbox" disabled={busy} bind:checked={allowOverrides}>
        {single ? 'Allow this workspace and its members to change the theme and font' : 'Allow organizations and members to change the theme and font'}
      </label>
      <p class="fp-hint">Turning this off enforces the server theme. Clearing it restores previous choices.</p>
      <div class="fp-actions">
        <Button type="submit" primary disabled={busy}>Save server theme</Button>
        {#if current.appearance}<Button disabled={busy} onclick={() => save(true)}>Clear server theme</Button>{/if}
      </div>
    </form>
  {:else if !organization}
    <p>Select the administration organization.</p>
  {:else if busy}
    <p role="status">Loading server settings…</p>
  {:else}
    <Button onclick={() => load(organization, lifecycle.signal)}>Reload server settings</Button>
  {/if}
</section>
