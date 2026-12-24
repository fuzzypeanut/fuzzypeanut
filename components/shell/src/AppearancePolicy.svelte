<script lang="ts">
  import type {EffectiveAppearance} from './appearance-policy'
  let {policy, administration = false}: {policy: EffectiveAppearance | null | undefined; administration?: boolean} = $props()
  const fonts = {system:'System', sans:'Sans serif', serif:'Serif'}
</script>

{#if policy === undefined}
  <p class="fp-hint">Checking theme and font settings…</p>
{:else if policy === null}
  <p class="fp-hint">Theme and font settings are unavailable. Changes are disabled while we retry.</p>
{:else}
  {#if policy.branding && policy.brandingSource && (!administration || policy.brandingSource === 'server')}
    <p class="fp-hint">{policy.brandingSource === 'server' ? 'Server' : 'Organization'} default · <bdi>{policy.branding.name}</bdi> · {fonts[policy.branding.font ?? 'system']}</p>
  {/if}
  {#if policy.lockedBy === 'server'}
    <p class="fp-hint">The server administrator has locked the theme and font. Your saved choices are unchanged.</p>
  {:else if !administration && policy.lockedBy === 'organization'}
    <p class="fp-hint">Your organization has locked the theme and font. Your saved choices are unchanged.</p>
  {:else if !administration && !policy.allowOverrides}
    <p class="fp-hint">Personal theme and font changes are disabled by policy.</p>
  {/if}
{/if}
