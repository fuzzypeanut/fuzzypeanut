<script lang="ts">
  import { onMount, tick, type Snippet } from 'svelte';

  interface Props {
    anchor: HTMLElement;
    onclose: () => void;
    children: Snippet;
    label?: string;
    align?: 'start' | 'end';
    focusFirst?: boolean;
  }
  let { anchor, onclose, children, label, align = 'start', focusFirst = true }: Props = $props();
  let el: HTMLDivElement | undefined = $state();
  let left = $state(0);
  let top = $state(0);

  onMount(() => {
    const r = anchor.getBoundingClientRect();
    left = align === 'end' ? r.right : r.left;
    top = r.bottom + 4;
    void tick().then(() => {
      if (!el) return;
      const p = el.getBoundingClientRect();
      if (align === 'end') left = r.right - p.width;
      if (left + p.width > innerWidth - 8) left = Math.max(8, innerWidth - p.width - 8);
      if (top + p.height > innerHeight - 8) top = Math.max(8, r.top - p.height - 4);
      if (focusFirst) (el.querySelector('input, button, [tabindex]') as HTMLElement | null)?.focus({ preventScroll: true });
    });
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (el?.contains(t) || anchor.contains(t)) return;
      onclose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onclose();
        anchor.focus();
      }
    };
    window.addEventListener('pointerdown', down, true);
    window.addEventListener('keydown', key, true);
    return () => {
      window.removeEventListener('pointerdown', down, true);
      window.removeEventListener('keydown', key, true);
    };
  });
</script>

<div class="fp-popover" role="dialog" aria-label={label} bind:this={el} style:left="{left}px" style:top="{top}px">
  {@render children()}
</div>
