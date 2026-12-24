<script lang="ts">
  import {onDestroy, onMount} from 'svelte'
  import {ApiError, OUTCOME_UNKNOWN, shell, type pluginSettings} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import SettingInput from './SettingInput.svelte'
  import {managedDraft, managedValue, mayLock, type Draft, type ManagedLevel} from './setting-value'

  let {organization, level, single = false}: {organization:string; level:ManagedLevel; single?:boolean} = $props()
  type Application = shell.ListManagedApplicationsResponse['applications'][number]
  const workspace = $derived(single && level==='organization')
  const title = $derived(workspace ? 'Workspace application defaults' : 'Application settings')
  let catalog = $state.raw<shell.ListManagedApplicationsResponse>()
  let busy = $state(false)
  let application = $state.raw<Application>()
  let open = $state(false)
  let loading = $state(false)
  let saving = $state(false)
  let snapshot = $state.raw<shell.ManagedSettings>()
  let selected = $state('')
  let draft = $state<Draft>()
  let pending = $state.raw<pluginSettings.Write>()
  let review = $state.raw<ApiError['limitConfirmation'] | ApiError['deletionConfirmation']>()
  let stale = $state(false)
  let error = $state('')
  let message = $state('')
  const field = $derived(snapshot?.settings.find(item=>item.id===selected))
  const disabled = $derived(saving || stale || !!pending)
  const lifetime = new AbortController()
  let editor:AbortController|undefined
  onDestroy(()=>{ lifetime.abort(); editor?.abort() })
  onMount(()=>{ void list() })

  async function list() {
    if (busy) return
    busy = true
    try {
      const result = await shell.listManagedApplications({level,organization},{signal:lifetime.signal})
      if (!lifetime.signal.aborted) catalog = result
    } catch {
      if (!lifetime.signal.aborted) catalog = {applications:[],unavailable:true}
    } finally { busy = false }
  }

  $effect(()=>{
    if (open) return
    editor?.abort()
    application = snapshot = draft = pending = review = undefined
  })

  function select(id:string) {
    message = error = ''
    selected = id
    draft = undefined
    const item = snapshot?.settings.find(f=>f.id===id)
    if (!item || !snapshot) return
    try { draft = managedDraft(item,level,snapshot.snapshot.values[item.id]) }
    catch { error = 'Use the application to manage this setting.' }
  }

  function show(result:shell.ManagedSettings) {
    if (!application || !Number.isSafeInteger(result.snapshot.revision) || result.snapshot.revision<0 ||
      !result.snapshot.values || !result.settings.length ||
      result.settings.some(item=>!item.id.startsWith(application!.id+'.') || !item.levels.includes(level))) {
      throw new Error('Unexpected settings response')
    }
    snapshot = result
    select(result.settings.find(f=>f.id===selected)?.id ?? result.settings[0].id)
  }

  async function load(app:Application) {
    editor?.abort()
    editor = new AbortController()
    const {signal} = editor
    application = app
    snapshot = pending = review = draft = undefined
    error = message = ''
    open = loading = true
    saving = stale = false
    try {
      const result = await shell.readManagedSettings({organization,level,plugin:app.id},{signal})
      if (!signal.aborted) show(result)
    } catch {
      if (signal.aborted) return
      error = 'These settings are unavailable or your access has changed.'
      void list()
    } finally { if (!signal.aborted) loading = false }
  }

  async function save(clear = false, confirm = false) {
    const signal = editor?.signal
    if (!open || !signal || signal.aborted || !field || !draft || !snapshot || !application || saving || stale) return
    error = message = ''
    if (confirm) {
      if (!pending || !review || (level!=='server' && review.organizations)) return
      pending = {...pending,requestId:crypto.randomUUID(),confirmation:review.confirmation}
      review = undefined
    } else if (review) return
    if (!pending) {
      try {
        const value = clear ? null : managedValue(field,level,draft)
        pending = {requestId:crypto.randomUUID(),revision:snapshot.snapshot.revision,values:{[selected]:value}}
      } catch {
        error = field.rule==='limit' ? 'Enter a minimum, a maximum or both. The minimum cannot exceed the maximum.' :
          'Check the value and try again.'
        return
      }
    }
    const body = pending
    saving = true
    try {
      const result = await shell.writeManagedSettings({organization,level,plugin:application.id,body},{signal})
      if (signal.aborted) return
      if (result.snapshot.revision!==body.revision+1) throw new ApiError(0,OUTCOME_UNKNOWN)
      show(result)
      pending = undefined
      if (!error) message = 'Application setting saved.'
    } catch (failure) {
      if (signal.aborted) return
      if (!(failure instanceof ApiError) || failure.code===OUTCOME_UNKNOWN || failure.status>=500) {
        error = 'The save could not be confirmed. Retry the same change or reload to check.'
      } else if (field.rule==='limit' && failure.deletionConfirmation &&
          (level==='server' || !failure.deletionConfirmation.organizations)) {
        review = failure.deletionConfirmation
      } else if (level==='server' && field.rule==='limit' && failure.limitConfirmation) {
        review = failure.limitConfirmation
      } else {
        pending = undefined
        if (failure.status===409 && failure.code==='STALE_CONFIRMATION' && body.confirmation) {
          error = 'The confirmation expired or the impact changed. Nothing was saved. Submit the change again for a fresh review.'
        } else if (failure.limitRange) {
          const {min,max} = failure.limitRange
          error = 'The limit was refused. Allowed minimum: '+(min ?? 'none')+'. Maximum: '+(max ?? 'none')+'.'
        } else if (failure.status===400) error = 'The application refused this value.'
        else {
          stale = true
          if (failure.status===401 || failure.status===403) {
            snapshot = draft = undefined
            void list()
          }
          error = 'The settings or your access changed. Reload before saving.'
        }
      }
    } finally { if (!signal.aborted) saving = false }
  }
</script>

{#if catalog && (catalog.applications.length || catalog.unavailable)}
  <section class="fp-panel" aria-label={title}>
    <h2>{title}</h2>
    <div class="fp-actions">
      {#each catalog.applications as app (app.id)}
        <Button onclick={()=>load(app)}>{app.label} {workspace ? 'defaults' : 'settings'}</Button>
      {/each}
    </div>
    {#if catalog.unavailable}
      <Status>Some application settings are unavailable.</Status>
      <Button disabled={busy} onclick={list}>Reload application list</Button>
    {/if}
  </section>
{/if}

<Dialog bind:open title={(application?.label ?? 'Application')+(workspace ? ' defaults' : ' settings')}>
  {#if loading}<Status kind="loading">Loading application settings…</Status>{/if}
  {#if message}<Status kind="success">{message}</Status>{/if}
  {#if error}<Status kind="error">{error}</Status>{/if}
  {#if snapshot && field}
    <p>{level==='server' ? 'These settings apply across the server.' : 'These settings apply only to this workspace.'}</p>
    <label>Setting
      <select value={selected} {disabled} onchange={event=>select(event.currentTarget.value)}>
        {#each snapshot.settings as option (option.id)}<option value={option.id}>{option.title}</option>{/each}
      </select>
    </label>
    <p>{field.description}</p>
    {#if draft}
      <form class="fp-form" onsubmit={event=>{event.preventDefault(); if (!disabled) void save()}}>
        {#if field.rule==='limit'}
          <label>Minimum <input type="number" step="any" value={draft.min} {disabled}
            oninput={event=>{if (draft) draft.min=event.currentTarget.value}}></label>
          <label>Maximum <input type="number" step="any" value={draft.max} {disabled}
            oninput={event=>{if (draft) draft.max=event.currentTarget.value}}></label>
        {:else}
          <SettingInput {field} {disabled} bind:draft={draft.input} />
          {#if mayLock(field,level)}
            <label><input type="checkbox" bind:checked={draft.locked} {disabled}> Lock this setting for lower levels</label>
          {/if}
        {/if}
        <div class="fp-actions">
          <Button primary type="submit" {disabled}>Save application setting</Button>
          <Button disabled={disabled || !Object.hasOwn(snapshot.snapshot.values,selected)} onclick={()=>save(true)}>Clear application setting</Button>
        </div>
      </form>
    {/if}
  {/if}
  {#if review}
    {#if 'members' in review}
      <Status kind="error">
        This change could delete content sooner for {review.members} {review.members===1 ? 'member' : 'members'}.
        It affects {review.items} {review.items===1 ? 'item' : 'items'}.
        The new limit cannot delete content for {review.graceDays} {review.graceDays===1 ? 'day' : 'days'}.
      </Status>
    {/if}
    {#if review.organizations}
      <Status>The new limit overrides saved limits in these organizations. Their choices will be kept.</Status>
      <ul>{#each review.organizations as org (org)}<li>{org}</li>{/each}</ul>
    {/if}
    <Button primary onclick={()=>save(false,true)}>{'members' in review ? 'Confirm earlier deletion' : 'Confirm limit'}</Button>
    <Button onclick={()=>{review = pending = undefined}}>Keep editing</Button>
  {:else if pending && !saving}
    <Button onclick={()=>save()}>Retry the same change</Button>
  {/if}
  {#if error && !saving && application}
    <Button onclick={()=>{if (application) void load(application)}}>Reload settings</Button>
  {/if}
</Dialog>
