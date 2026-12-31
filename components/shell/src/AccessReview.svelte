<script lang="ts">
  import {type ApplicationActions} from '../../sdk-typescript/src/index'
  import {permissionLabel, replacements, type ReviewedPermission} from './permissions'

  /** The part of a plugin review about the access that people already had. */
  let {plugin, name, permissions, waiting = [], connections = 0, disabled = false, restore = $bindable(null), replace = $bindable(true)}: {
    plugin: string; name: string; permissions: ReviewedPermission[]; waiting?: ApplicationActions['setAside']
    connections?: number; disabled?: boolean; restore?: boolean | null; replace?: boolean} = $props()
  const known = $derived(new Map(permissions.map(permission => [permission.id, permission])))
  const earlier = $derived(waiting.filter(item => item.pluginId === plugin))
  const replacing = $derived(replacements(permissions))
  const successors = $derived(new Map(replacing.map(item => [item.from, item.by.map(permissionLabel).join(' and ')])))
  const returning = $derived(earlier.filter(item => known.has(item.action) || (replace && successors.has(item.action))))
  const possible = $derived(returning.length > 0 || connections > 0)
  // Yes is no answer any more once the new permissions are not given either.
  $effect(() => { if (restore && !possible) restore = null })

  function holders(item: ApplicationActions['setAside'][number]) {
    const more = item.groupCount - item.groups.length
    return [item.groups.length ? (item.groupCount === 1 ? 'group ' : 'groups ') + item.groups.join(', ')
      + (more > 0 ? ` and ${more} more` : '') : '',
      item.memberCount ? `${item.memberCount} ${item.memberCount === 1 ? 'member' : 'members'} individually` : '']
      .filter(Boolean).join('; ')
  }
</script>

{#if earlier.length || connections}
  <fieldset {disabled}>
    <legend>Earlier access to {name}</legend>
    <p>{name} was installed here before. When it was uninstalled, this was set aside:</p>
    <ul>
      {#each earlier as item (item.action)}
        <li>{known.has(item.action) ? permissionLabel(known.get(item.action)!) : item.action}: {holders(item)}{known.has(item.action)
          ? '' : successors.has(item.action) ? ` (becomes ${successors.get(item.action)})`
            : ' (this release does not have the permission)'}</li>
      {/each}
      {#if connections}
        <li>{connections} {connections === 1 ? 'connection' : 'connections'} to other applications</li>
      {/if}
    </ul>
    {#if connections}
      <p>A connection can return only if the other application is installed too and its connections were not deleted.</p>
    {/if}
    <label class="consent"><input type="radio" name={`earlier-${plugin}`} value={true} bind:group={restore} disabled={!possible}>
      <span>{returning.length ? 'Give the same people this access again' + (connections ? ' and allow the connections again' : '')
        : connections ? 'Allow the connections again' : 'Give the same people this access again'}</span></label>
    <label class="consent"><input type="radio" name={`earlier-${plugin}`} value={false} bind:group={restore}>
      <span>Delete it. {connections ? earlier.length ? 'You then give access and connect the applications anew'
        : 'You then connect the applications anew' : 'You then give access anew'}</span></label>
  </fieldset>
{/if}
{#if replacing.length}
  <fieldset {disabled}>
    <legend>Changed permissions</legend>
    {#each replacing as item (item.from)}
      <p><code>{item.from}</code> becomes {item.by.map(permissionLabel).join(' and ')}.</p>
    {/each}
    <label class="consent"><input type="checkbox" bind:checked={replace}>
      <span>Give the new permissions to the people who have the earlier one</span></label>
  </fieldset>
{/if}

<style>
  .consent { display: flex; align-items: baseline; gap: 0.5rem; }
  code { overflow-wrap: anywhere; }
</style>
