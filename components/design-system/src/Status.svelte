<script lang="ts">
  import type { Snippet } from 'svelte'
  let {kind = 'info', children}: {
    kind?: 'info' | 'loading' | 'error' | 'empty' | 'success'; children: Snippet
  } = $props()
</script>

<div class="fp-status" data-kind={kind} role={kind === 'error' ? 'alert' : 'status'} aria-busy={kind === 'loading'}>
  {@render children()}
</div>
