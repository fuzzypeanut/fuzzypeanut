<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements'
  let {label, icon, active = false, href, onfollow, ...attributes}: HTMLButtonAttributes & {
    label: string; icon: 'applications' | 'contacts' | 'calendar' | 'documents' | 'presentations' | 'files' | 'spreadsheets' | 'mail' | 'groups' | 'audit' | 'account' | 'exit'; active?: boolean; href?: string; onfollow?: (event: MouseEvent) => void
  } = $props()
</script>

{#snippet content()}
  <span aria-hidden="true" class="fp-nav-icon" data-icon={icon}>
    {#if icon === 'contacts'}
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
        <rect x="5" y="3" width="15" height="18" rx="2"/>
        <path d="M3 7h3M3 12h3M3 17h3M9 17v-1a3 3 0 0 1 3-3h1a3 3 0 0 1 3 3v1"/>
        <circle cx="12.5" cy="9" r="2"/>
      </svg>
    {:else if icon === 'calendar' || icon === 'documents' || icon === 'presentations' || icon === 'mail' || icon === 'files' || icon === 'spreadsheets'}
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
        {#if icon === 'calendar'}
          <rect x="3" y="5" width="18" height="16" rx="2"/><path d="M7 3v4m10-4v4M3 10h18m-13 5h2m4 0h2"/>
        {:else if icon === 'documents'}
          <path d="M6 3h8l4 4v14H6zM14 3v5h4M9 12h6m-6 4h6"/>
        {:else if icon === 'presentations'}
          <rect x="3" y="4" width="18" height="13" rx="2"/><path d="M12 17v4m-3 0h6m-5-13 5 2.5L10 13z"/>
        {:else if icon === 'files'}
          <path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
        {:else if icon === 'spreadsheets'}
          <rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 9h18M3 14.5h18M10 9v11m5-11v11"/>
        {:else}
          <rect x="3" y="5" width="18" height="14" rx="2"/><path d="m3 7 9 6 9-6"/>
        {/if}
      </svg>
    {:else}
      {{applications: '▦', groups: '♙', audit: '▤', account: '◎', exit: '↪'}[icon]}
    {/if}
  </span>
  <span class="fp-nav-label">{label}</span>
{/snippet}
{#if href}
  <a class="fp-nav-item" {href} title={label} aria-current={active ? 'page' : undefined} onclick={onfollow}>{@render content()}</a>
{:else}
  <button {...attributes} type="button" class="fp-nav-item" title={label} aria-current={active ? 'page' : undefined}>{@render content()}</button>
{/if}
