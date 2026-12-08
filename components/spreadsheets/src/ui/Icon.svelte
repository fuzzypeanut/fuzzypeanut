<script lang="ts">
  let { path, size = 18, title = '' }: { path: string; size?: number; title?: string } = $props();
</script>

<svg width={size} height={size} viewBox="0 0 24 24" aria-hidden={title ? undefined : 'true'} role={title ? 'img' : undefined}>
  {#if title}<title>{title}</title>{/if}
  <path d={path} fill="currentColor" />
</svg>

<style>
  svg {
    display: block;
    flex: none;
  }
</style>
