<script lang="ts">
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import type {SettingsListState} from './settings-list'

  let {list, subject, action, reload}: {list:SettingsListState; subject:string; action:string; reload:()=>void} = $props()
  let box = $state<HTMLElement>()
  let offered = $state(false)
  $effect.pre(()=>{
    if (list==='unavailable') offered = true
    else if (list!=='retrying') {
      // The button goes away. Whoever pressed it stays where they were.
      if (box?.contains(document.activeElement)) box.focus()
      offered = false
    }
  })
</script>

<!-- Only the outcome is announced, not each attempt. -->
<div bind:this={box} tabindex="-1">
  {#if list==='retrying'}<p class="fp-hint">Some {subject} are unavailable. Trying again…</p>
  {:else if list==='unavailable'}<Status>Some {subject} are unavailable.</Status>
  {:else if list==='recovered'}<Status kind="success">All {subject} are available again.</Status>{/if}
  {#if offered}<Button onclick={reload}>{action}</Button>{/if}
</div>
