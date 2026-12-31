<script lang="ts">
  import { onDestroy, type Snippet } from 'svelte'
  import Button from './Button.svelte'
  let { open = $bindable(false), title, children, footer }: {open?: boolean; title: string; children: Snippet; footer?: Snippet} = $props()
  let dialog: HTMLDialogElement
  const heading = $props.id()
  let previousFocus: HTMLElement | undefined

  function restoreFocus() {
    const previous = previousFocus
    previousFocus = undefined
    if (previous?.isConnected) previous.focus({preventScroll:true})
  }

  onDestroy(restoreFocus)
  $effect(() => {
    if (open && !dialog.open) {
      const active = dialog.ownerDocument.activeElement
      previousFocus = active instanceof HTMLElement ? active : undefined
      dialog.showModal()
    }
    if (!open && dialog.open) dialog.close()
  })
</script>
<dialog class="fp-dialog" bind:this={dialog} aria-labelledby={heading} onclose={() => {
    // The browser reports the closing later. If the dialog is open again by then, the report is about the time before.
    // If its view is gone by then, onDestroy has returned the focus.
    if (!dialog || dialog.open) return
    // Restore focus only if nothing else took it meanwhile, such as a view moving focus to its result.
    const active = dialog.ownerDocument.activeElement
    if (!active || active === dialog.ownerDocument.body || dialog.contains(active)) restoreFocus()
    else previousFocus = undefined
    open = false
  }}
  onkeydown={event => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      open = false
    }
  }}>
  <h2 id={heading}>{title}</h2>
  {@render children()}
  {#if footer}
    <div class="fp-actions dialog-actions">{@render footer()}</div>
  {:else}
    <form method="dialog" onsubmit={event => { event.preventDefault(); open = false }}><Button type="submit">Close</Button></form>
  {/if}
</dialog>

<style>
  .dialog-actions { justify-content:end; margin-top:1rem; }
</style>
