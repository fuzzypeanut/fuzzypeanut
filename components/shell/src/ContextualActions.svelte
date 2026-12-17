<script lang="ts">
  // The Shell-drawn menu of contextual actions inside a host application (contracts/contextual-actions-v1.md).
  // Labels are text; the provider runs no code here.
  import Button from '../../design-system/src/Button.svelte'
  import Menu from '../../design-system/src/Menu.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import type {ContextualAction} from '../../sdk-typescript/src/index'

  let {menu, select}: {
    menu: {actions: ContextualAction[]; message: string; busy: boolean}
    select: (id: string) => void
  } = $props()
</script>

{#if menu.actions.length}
  <Menu label="Actions">
    {#each menu.actions as action (action.id)}
      <Button disabled={menu.busy} data-action={action.id} onclick={() => select(action.id)}>{action.label}</Button>
    {/each}
  </Menu>
{/if}
{#if menu.message}<Status kind="error">{menu.message}</Status>{/if}
