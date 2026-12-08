<script lang="ts">
  import type { Snippet } from 'svelte'
  let {title, description, actions}: {title: string; description?: string; actions?: Snippet} = $props()
</script>

<div class="fp-page-header">
  <div>
    <h1>{title}</h1>
    {#if description}<p>{description}</p>{/if}
  </div>
  {#if actions}<div class="fp-actions">{@render actions()}</div>{/if}
</div>
