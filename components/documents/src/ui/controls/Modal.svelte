<script lang="ts">
  import { onMount, type Snippet } from 'svelte';
  import { X } from '../icons';

  interface Props {
    title: string;
    onclose: () => void;
    children: Snippet;
    actions?: Snippet;
    width?: number;
    /** Submits on Enter inside inputs. */
    onsubmit?: () => void;
  }
  let { title, onclose, children, actions, width = 520, onsubmit }: Props = $props();
  let dialog: HTMLElement | undefined = $state();
  const previouslyFocused = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;

  onMount(() => {
    const first = dialog?.querySelector<HTMLElement>('[autofocus], input:not([type=hidden]):not([disabled]), select, textarea, button.fp-btn-primary');
    first?.focus();
    if (first instanceof HTMLInputElement && first.type === 'text') first.select();
    return () => {
      if (previouslyFocused && document.contains(previouslyFocused) && !previouslyFocused.closest('.fp-editor-menu')) previouslyFocused.focus({ preventScroll: true });
    };
  });

  function onkeydown(e: KeyboardEvent) {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onclose();
    } else if (e.key === 'Tab' && dialog) {
      const f = [...dialog.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])')].filter((x) => !x.hasAttribute('disabled') && x.offsetParent !== null);
      if (!f.length) return;
      const first = f[0];
      const last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        last.focus();
        e.preventDefault();
      } else if (!e.shiftKey && document.activeElement === last) {
        first.focus();
        e.preventDefault();
      }
    } else if (e.key === 'Enter' && onsubmit && (e.target as HTMLElement).tagName === 'INPUT' && (e.target as HTMLInputElement).type !== 'checkbox') {
      e.preventDefault();
      onsubmit();
    }
  }
</script>

<div class="fp-scrim" role="presentation" onmousedown={(e) => e.target === e.currentTarget && onclose()}>
  <div class="fp-editor-dialog" role="dialog" aria-modal="true" aria-label={title} bind:this={dialog} style:width="min({width}px, 100%)" {onkeydown} tabindex="-1">
    <div class="fp-editor-dialog-head">
      <h2>{title}</h2>
      <button type="button" class="fp-icon-btn fp-icon-btn-round" aria-label="Close" onclick={onclose}><X size={20} /></button>
    </div>
    <div class="fp-editor-dialog-body">
      {@render children()}
    </div>
    {#if actions}
      <div class="fp-editor-dialog-actions">{@render actions()}</div>
    {/if}
  </div>
</div>
