<script lang="ts">
  import type { Snippet } from 'svelte'
  let {children, footer, mobileSummary, mobileOpen = false, collapsed = false}: {children: Snippet; footer?: Snippet; mobileSummary?: Snippet; mobileOpen?: boolean; collapsed?: boolean} = $props()
</script>

<aside class="fp-sidebar" data-collapsed={collapsed} data-mobile-open={mobileSummary ? mobileOpen : undefined}>
  {#if mobileSummary}<div class="fp-nav-mobile-summary">{@render mobileSummary()}</div>{/if}
  <nav aria-label="Workspace" class="fp-nav" id="workspace-navigation">
    {@render children()}
  </nav>
  {#if footer}<div class="fp-nav-footer">{@render footer()}</div>{/if}
</aside>
