<script lang="ts">
  import core from '../../../contracts/settings/core-appearance-v1.json'
  import {appearance, ApiError} from '../../sdk-typescript/src/index'
  import InheritancePreview from './InheritancePreview.svelte'
  import Button from '../../design-system/src/Button.svelte'
  import PageHeader from '../../design-system/src/PageHeader.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import {defaultTheme, fonts, ocean, parseTheme, type Theme} from '../../design-system/src/theme'

  const modes = ['light', 'dark'] as const
  let {organization, signIn}: {organization:string; signIn:boolean} = $props()
  let current = $state<appearance.ServerAppearance | null>(null)
  let draft = $state<Theme>(structuredClone(defaultTheme))
  let allowOverrides = $state(true)
  let busy = $state(false)
  let error = $state('')
  let notice = $state('')
  let lifecycle: AbortController
  let attempt: {body: string; revision: number; id: string} | undefined

  function display(result: appearance.ServerAppearance) {
    current = result
    draft = structuredClone(result.appearance?.branding ?? defaultTheme)
    allowOverrides = result.appearance?.allowOverrides ?? true
    attempt = undefined
  }

  function denied(failure: unknown) {
    return failure instanceof ApiError && (failure.status === 401 || failure.status === 403)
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
      const result = await appearance.updateServerAppearance({organization: org, body,
        ifMatch: '"' + attempt.revision + '"', idempotencyKey: attempt.id}, {signal})
      if (signal.aborted) return
      display(result)
      notice = clear ? 'Server theme cleared.' : 'Server theme saved.'
    } catch (failure) {
      if (signal.aborted) return
      if (denied(failure)) {
        current = null
        error = 'You need permission to manage server settings.'
      } else if (failure instanceof ApiError && failure.status === 409) {
        await load(org, signal)
        if (!signal.aborted && current) error = 'Another administrator changed the theme. Review the latest settings before saving.'
      } else error = 'Could not confirm the change. Retry to check the result.'
    } finally { if (!signal.aborted) busy = false }
  }
</script>

<PageHeader title="Server settings" description="These settings apply to everyone on this server." />
{#if current}<InheritancePreview {organization} {signIn} />{/if}
<section class="fp-panel" aria-label="Core settings">
  <h2>Theme and font</h2>
  {#if error}<Status kind="error">{error}</Status>{/if}
  {#if notice}<Status kind="success">{notice}</Status>{/if}
  {#if current}
    <p class="fp-hint">{current.appearance ? 'Current server theme · ' + current.appearance.branding.name : 'No server theme is set.'}</p>
    <form class="fp-form" onsubmit={event => {event.preventDefault(); void save(false)}}>
      <div class="fp-actions">
        <Button disabled={busy} onclick={() => draft = structuredClone(defaultTheme)}>Use FuzzyPeanut</Button>
        <Button disabled={busy} onclick={() => draft = structuredClone(ocean)}>Use Ocean</Button>
      </div>
      <label class="fp-field" data-setting={core.palette.id}>Theme name
        <input class="fp-input" required maxlength="80" disabled={busy} bind:value={draft.name}>
      </label>
      <label class="fp-field" data-setting={core.font.id}>Server font
        <select disabled={busy} value={draft.font ?? 'system'} onchange={event => draft.font = event.currentTarget.value as Theme['font']}>
          {#each fonts as font}<option value={font}>{font === 'system' ? 'System' : font === 'sans' ? 'Sans serif' : 'Serif'}</option>{/each}
        </select>
      </label>
      {#each modes as mode}
        <div class="fp-form-row">
          <label class="fp-field">{mode === 'light' ? 'Light' : 'Dark'} accent
            <input type="color" disabled={busy} bind:value={draft[mode].accent}>
          </label>
          <label class="fp-field">{mode === 'light' ? 'Light' : 'Dark'} accent text
            <input type="color" disabled={busy} bind:value={draft[mode].onAccent}>
          </label>
        </div>
      {/each}
      <label><input type="checkbox" disabled={busy} bind:checked={allowOverrides}> Allow organizations and members to change the theme and font</label>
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
