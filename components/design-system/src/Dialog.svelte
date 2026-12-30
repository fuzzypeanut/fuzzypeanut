<script lang="ts">
  import { onDestroy, type Snippet } from 'svelte'
  import Button from './Button.svelte'
  // focusHeading starts at the title and not at the first control: for a decision that must be read first.
  let { open = $bindable(false), title, children, footer, focusHeading = false, describedBy }: {
    open?: boolean; title: string; children: Snippet; footer?: Snippet; focusHeading?: boolean; describedBy?: string
  } = $props()
  let dialog: HTMLDialogElement
  let headingElement: HTMLHeadingElement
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
      if (focusHeading) headingElement.focus()
    }
    if (!open && dialog.open) dialog.close()
  })
</script>
<dialog class="fp-dialog" bind:this={dialog} aria-labelledby={heading} aria-describedby={describedBy} onclose={() => {
    // Restore focus only if nothing else took it meanwhile, such as a view moving focus to its result.
    const active = dialog.ownerDocument.activeElement
    if (!active || active === dialog.ownerDocument.body || dialog.contains(active)) restoreFocus()
    else previousFocus = undefined
    open = false
  }}
  onkeydown={event => {
    if (event.key === 'Escape' && !event.defaultPrevented) {
      event.preventDefault()
      dialog.close()
    }
  }}>
  <h2 id={heading} bind:this={headingElement} tabindex={focusHeading ? -1 : undefined}>{title}</h2>
  {@render children()}
  {#if footer}
    <div class="fp-actions dialog-actions">{@render footer()}</div>
  {:else}
    <form method="dialog"><Button type="submit">Close</Button></form>
  {/if}
</dialog>

<style>
  .dialog-actions { justify-content:end; margin-top:1rem; }
</style>
