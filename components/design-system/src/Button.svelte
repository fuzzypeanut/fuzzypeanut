<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements'
  let { children, primary = false, variant, type = 'button', ...attributes }: HTMLButtonAttributes & {primary?: boolean; variant?: "primary" | "secondary" | "tertiary" | "destructive"} = $props()
</script>
<button {...attributes} {type} class={["fp-button", attributes.class]} data-variant={variant ?? (primary ? "primary" : "secondary")}>{@render children?.()}</button>
