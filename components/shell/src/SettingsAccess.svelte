<script lang="ts">
  import {onDestroy} from 'svelte'
  import {shell} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {organization}: {organization:string} = $props()
  let page = $state.raw<shell.ReadSettingsAccessResponse>()
  let busy = $state(false)
  let failed = $state(false)
  const lifetime = new AbortController()
  onDestroy(()=>lifetime.abort())

  async function load(before?:number) {
    if (busy) return
    busy = true
    failed = false
    try {
      const result = await shell.readSettingsAccess({organization,before},{signal:lifetime.signal})
      if (!lifetime.signal.aborted) page = result
    } catch {
      page = undefined
      failed = true
    } finally { busy = false }
  }
</script>

<section class="fp-panel" aria-label="Settings access">
  <h2>Settings access</h2>
  <p>See which administrators viewed your effective settings in this workspace. Private values stay hidden.</p>
  <Button onclick={()=>load()} disabled={busy}>{page ? 'Show latest access' : 'View settings access'}</Button>
  {#if busy}<Status kind="loading">Checking access history…</Status>{/if}
  {#if failed}<Status kind="error">Settings access history is unavailable. Try again.</Status>{/if}
  {#if page}
    {#if !page.items.length}
      <p>No settings views are recorded for this period.</p>
    {:else}
      <ol>
        {#each page.items as item}
          <li>
            <time datetime={item.occurredAt}>{new Date(item.occurredAt).toLocaleString()}</time>
            · Administrator <code>{item.actorId}</code> · Application <code>{item.applicationId}</code>
            {#if item.testId}· Test <code>{item.testId}</code>{/if}
          </li>
        {/each}
      </ol>
    {/if}
    {#if page.before!==null}
      <Button disabled={busy} onclick={()=>load(page?.before ?? undefined)}>Show older access</Button>
    {/if}
  {/if}
</section>

<style>
  code { overflow-wrap: anywhere; }
</style>
