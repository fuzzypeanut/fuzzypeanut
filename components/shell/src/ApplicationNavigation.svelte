<script lang="ts">
  import { untrack, type Snippet } from 'svelte'
  import type { ApplicationSummary } from '../../sdk-typescript/src/index'

  let {applications, active, preferenceKey, applicationLink}: {
    applications: ApplicationSummary[]
    active?: string
    preferenceKey: string
    applicationLink: Snippet<[ApplicationSummary]>
  } = $props()

  const storageKey = 'fp.navigation.expansion.' + untrack(() => preferenceKey)
  function readPreference(): Set<string> {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
      return new Set(Array.isArray(value) ? value.filter(id => typeof id === 'string') : [])
    } catch { return new Set() }
  }

  let preference = $state(readPreference())
  let overrides = $state(new Map<string, boolean>())
  const byId = $derived(new Map(applications.map(app => [app.pluginId, app])))
  const groups = $derived.by(() => {
    const result = new Map<string, ApplicationSummary[]>()
    for (const app of applications) {
      const parent = app.navigationParent
      if (!parent || !byId.has(parent)) continue
      const children = result.get(parent) ?? []
      children.push(app)
      result.set(parent, children)
    }
    return result
  })
  const roots = $derived(applications.filter(app => !app.navigationParent || !byId.has(app.navigationParent)))

  const activePath = $derived.by(() => {
    const ancestors = new Set<string>()
    let parent = active && byId.get(active)?.navigationParent
    while (parent && !ancestors.has(parent)) {
      ancestors.add(parent)
      parent = byId.get(parent)?.navigationParent
    }
    return ancestors
  })
  $effect(() => {
    // Preserve a manual collapse on this route across catalog polling.
    active
    if (untrack(() => overrides.size)) overrides = new Map()
  })

  function expanded(id: string) {
    return overrides.get(id) ?? (preference.has(id) || activePath.has(id))
  }

  function toggle(id: string) {
    const open = !expanded(id)
    overrides = new Map(overrides).set(id, open)
    const next = new Set(preference)
    if (open) next.add(id)
    else next.delete(id)
    preference = next
    try { localStorage.setItem(storageKey, JSON.stringify([...next])) } catch { /* optional preference */ }
  }
</script>

{#snippet list(entries: ApplicationSummary[], id: string | undefined, hidden: boolean)}
  <ul {id} {hidden} class="application-list" class:child-list={!!id}>
    {#each entries as app (app.pluginId)}
      {@const children = groups.get(app.pluginId)}
      <li>
        {#if children?.length}
          {@const open = expanded(app.pluginId)}
          {@const controls = 'fp-navigation-children-' + app.pluginId}
          <div class="application-group">
            {@render applicationLink(app)}
            <button type="button" class="application-disclosure" aria-expanded={open} aria-controls={controls}
              aria-label={app.label + ' subapplications'} title={app.label + ' subapplications'}
              onclick={() => toggle(app.pluginId)}>
              <span aria-hidden="true">{open ? '▾' : '▸'}</span>
            </button>
          </div>
          {@render list(children, controls, !open)}
        {:else}
          {@render applicationLink(app)}
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

{#if roots.length}
  {@render list(roots, undefined, false)}
{/if}

<style>
  .application-list {
    list-style: none;
    display: grid;
    gap: .25rem;
    min-inline-size: 0;
    grid-column: 1 / -1;
    margin: 0;
    padding: 0;
  }
  .application-list[hidden] { display: none; }
  .application-list li { min-inline-size: 0; }
  .child-list {
    border-inline-start: 1px solid var(--divider);
    margin-inline-start: .75rem;
    padding-inline-start: .35rem;
  }
  .application-group { display: flex; align-items: stretch; min-inline-size: 0; }
  .application-group :global(.fp-nav-item) { min-inline-size: 0; }
  li :global(.fp-nav-label) { overflow-wrap: anywhere; }
  .application-disclosure {
    flex: none;
    min-inline-size: var(--control-height);
    min-block-size: var(--control-height);
    color: var(--muted);
    border: 1px solid transparent;
    border-radius: var(--radius);
    background: transparent;
    cursor: pointer;
  }
  .application-disclosure:hover { color: var(--text); background: var(--hover); }
  .application-disclosure:focus-visible { outline: 2px solid var(--focus); outline-offset: -2px; }
  @media (min-width: 43.01rem) {
    :global([data-collapsed=true]) .application-group { flex-direction: column; }
    :global([data-collapsed=true]) .child-list {
      margin-inline-start: .125rem;
      padding-inline-start: .125rem;
    }
  }
</style>
