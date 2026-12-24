<script lang="ts">
  import type {pluginSettings} from '../../sdk-typescript/src/index'
  import {levelName} from './setting-value'

  let {item, measured = false}: {item:pluginSettings.ResolvedItem; measured?:boolean} = $props()
</script>

{#if item === null}
  <p>No value is set.</p>
{:else if Array.isArray(item)}
  {#if !item.length}<p>No entries.</p>{/if}
  {#each ['server','organization','personal'] as level}
    {@const entries = item.filter(entry=>entry.source===level)}
    {#if entries.length}
      <details>
        <summary>{levelName[entries[0].source]} entries ({entries.length})</summary>
        <pre>{entries.map(entry=>entry.value).join('\n')}</pre>
      </details>
    {/if}
  {/each}
{:else if 'min' in item}
  {#if item.valueSource === null}
    <p>Built-in default · {item.value}</p>
  {:else if item.valueSource}
    <p>Current value from {levelName[item.valueSource]} · {item.value}</p>
  {:else}
    <p>Current value · {item.value}</p>
  {/if}
  {#if item.minSource}<p>Minimum from {levelName[item.minSource]} · {item.min}</p>{/if}
  {#if item.maxSource}<p>Maximum from {levelName[item.maxSource]} · {item.max}</p>{/if}
{:else if measured}
  <p>Calculated for this member · {item.value}</p>
{:else}
  <p>{item.source === null ? 'Built-in default' : 'Current value from ' + levelName[item.source]} · {Array.isArray(item.value) ? item.value.join(', ') :
      typeof item.value === 'boolean' ? (item.value ? 'On' : 'Off') : item.value}</p>
  {#if item.locked && item.source}<p>Locked by {levelName[item.source]}.</p>{/if}
{/if}

<style>
  p, pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  pre { max-block-size: 12rem; overflow: auto; }
</style>
