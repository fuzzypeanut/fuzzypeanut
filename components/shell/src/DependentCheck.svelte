<script lang="ts">
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {name, check, count, gone, retry}: {
    name: string; check: 'loading' | 'failed' | 'gone' | 'ready'; count: number; gone: string; retry: () => void
  } = $props()
  let status: HTMLElement
  const text = $derived(check === 'loading' ? `Checking which plugins require ${name}…`
    : check === 'failed' ? ''
    : check === 'gone' ? gone
    : count === 0 ? `No plugin requires ${name}.`
    : count === 1 ? `1 plugin requires ${name}.` : `${count} plugins require ${name}.`)
</script>

<!-- Always present: a screen reader announces a changed text, but not reliably an element that is new. -->
<p bind:this={status} role="status" tabindex="-1" aria-busy={check === 'loading'}>{text}</p>
{#if check === 'failed'}
  <Status kind="error">The plugins that require {name} could not be loaded.</Status>
  <!-- The button disappears with the failure, so the focus moves to the status first. -->
  <Button onclick={() => { status.focus(); retry() }}>Try again</Button>
{/if}

<style>
  p { overflow-wrap: anywhere; }
</style>
