<script lang="ts">
  import {onDestroy, onMount} from 'svelte'
  import {ApiError, OUTCOME_UNKNOWN, settings, shell, type pluginSettings} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import InterfaceChoice from './InterfaceChoice.svelte'
  import SettingInput from './SettingInput.svelte'
  import {followSettingsList, type SettingsListState} from './settings-list'
  import SettingsListStatus from './SettingsListStatus.svelte'
  import {workspaceLaunchUrl} from './workspace-route'
  import {managedDraft, managedValue, mayLock, sharingNotice, type Draft, type ManagedLevel} from './setting-value'

  let {organization, level, single = false, chooseProvider}: {organization:string; level:ManagedLevel; single?:boolean; chooseProvider?:()=>void} = $props()
  type Application = shell.ListManagedApplicationsResponse['applications'][number]
  const workspace = $derived(single && level==='organization')
  const title = $derived(workspace ? 'Workspace application defaults' : 'Application settings')
  let applications = $state.raw<Application[]>([])
  let listState = $state<SettingsListState>('complete')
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
  const workspaceLink = $derived(application && field?.editor==='application' && level==='organization'
    ? workspaceLaunchUrl(snapshot?.workspaceOrigin,location.hostname,organization,application.id) : undefined)
  const inherited = $derived(level==='organization' && field?.levels.includes('server') &&
    !field.private && !field.referenceType ? snapshot?.inherited?.[selected] : undefined)
  const locked = $derived(!!(inherited && typeof inherited==='object' && 'locked' in inherited && inherited.locked))
  const bounds = $derived(inherited && typeof inherited==='object' && ('min' in inherited || 'max' in inherited) ? inherited : undefined)
  const overridden = $derived.by(()=>{
    const stored = snapshot?.snapshot.values[selected]
    return !!(bounds && stored && typeof stored==='object' && ('min' in stored || 'max' in stored) &&
      settings.limitConflict(bounds,stored))
  })
  const busyEditor = $derived(saving || stale || !!pending)
  const disabled = $derived(busyEditor || locked)
  let editor:AbortController|undefined
  onDestroy(()=>{ follower.stop(); editor?.abort() })
  onMount(()=>{ void list() })

  const follower = followSettingsList(signal=>shell.listManagedApplications({level,organization},{signal}),
    (found,state)=>{ applications = found; listState = state })
  const list = ()=>follower.reload()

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
    if (!item || !snapshot || item.editor) return
    try { draft = managedDraft(item,locked ? 'server' : level,locked ? inherited : snapshot.snapshot.values[item.id]) }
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
    if (!open || !signal || signal.aborted || !field || !draft || !snapshot || !application || saving || stale || locked) return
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
      const refresh = level==='organization' && (snapshot.inherited!==undefined || snapshot.existingSharedBooks!==undefined)
      show(result)
      pending = undefined
      if (refresh) {
        // A saved receipt never carries server data. Read it again under the current grant.
        try {
          const current = await shell.readManagedSettings({organization,level,plugin:application.id},{signal})
          if (signal.aborted) return
          show(current)
          if (current.snapshot.revision!==result.snapshot.revision) {
            message = 'Application setting saved. A newer change is also shown.'
            return
          }
        } catch {
          if (signal.aborted) return
          snapshot = draft = undefined
          error = 'Application setting saved. Reload to see the current settings.'
          void list()
          return
        }
      }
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

{#if applications.length || listState==='retrying' || listState==='unavailable'}
  <section class="fp-panel" aria-label={title}>
    <h2>{title}</h2>
    <div class="fp-actions">
      {#each applications as app (app.id)}
        <Button onclick={()=>load(app)}>{app.label} {workspace ? 'defaults' : 'settings'}</Button>
      {/each}
    </div>
    <SettingsListStatus list={listState} subject="application settings" action="Reload application list" reload={list} />
  </section>
{/if}

<Dialog bind:open title={(application?.label ?? 'Application')+(workspace ? ' defaults' : ' settings')}>
  {#if loading}<Status kind="loading">Loading application settings…</Status>{/if}
  {#if message}<Status kind="success">{message}</Status>{/if}
  {#if error}<Status kind="error">{error}</Status>{/if}
  {#if application && chooseProvider}<InterfaceChoice {organization} plugin={application.id} choose={chooseProvider} />{/if}
  {#if snapshot && field}
    <p>{level==='server' ? 'These settings apply across the server.' : 'These settings apply only to this workspace.'}</p>
    <label>Setting
      <select value={selected} disabled={busyEditor} onchange={event=>select(event.currentTarget.value)}>
        {#each snapshot.settings as option (option.id)}<option value={option.id}>{option.title}</option>{/each}
      </select>
    </label>
    <p>{field.description}</p>
    {@const sharing = sharingNotice(level,field.id,snapshot.existingSharedBooks)}
    {#if sharing}<p>{sharing}</p>{/if}
    {#if field.editor==='application'}
      {#if workspaceLink}
        <p><a href={workspaceLink} target="_blank" rel="noopener noreferrer">Open {application?.label} in a new tab</a>
          to manage these records. The application checks your access separately.</p>
      {:else}
        <p>Open {application?.label} to manage these records. The application checks your access separately.</p>
      {/if}
    {:else if Array.isArray(inherited)}
      <details>
        <summary>Server entries ({inherited.length})</summary>
        <pre>{inherited.join('\n')}</pre>
      </details>
    {:else if bounds}
      {#if bounds.min!==undefined}<p>Minimum from Server · {bounds.min}</p>{/if}
      {#if bounds.max!==undefined}<p>Maximum from Server · {bounds.max}</p>{/if}
      {#if overridden}<Status>The server limit overrides the saved range. Your workspace keeps its original values.</Status>{/if}
    {:else if inherited && typeof inherited==='object' && 'value' in inherited}
      <p>Server default · {Array.isArray(inherited.value) ? inherited.value.join(', ') :
        inherited.value===true ? 'On' : inherited.value===false ? 'Off' : inherited.value}</p>
      {#if locked}<Status>Locked by Server. Your workspace choice is preserved.</Status>{/if}
    {:else if level==='organization' && field.levels.includes('server') && !field.private && !field.referenceType && !snapshot.inherited}
      <p>This application does not report inherited server settings.</p>
    {/if}
    {#if draft}
      <form class="fp-form" onsubmit={event=>{event.preventDefault(); if (!disabled) void save()}}>
        {#if field.rule==='limit'}
          <label>Minimum <input type="number" step="any" value={draft.min} min={bounds?.min} max={bounds?.max} {disabled}
            oninput={event=>{if (draft) draft.min=event.currentTarget.value}}></label>
          <label>Maximum <input type="number" step="any" value={draft.max} min={bounds?.min} max={bounds?.max} {disabled}
            oninput={event=>{if (draft) draft.max=event.currentTarget.value}}></label>
        {:else}
          <SettingInput {field} {disabled} bind:draft={draft.input} />
          {#if mayLock(field,level) && !locked}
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

<style>
  pre { white-space: pre-wrap; overflow-wrap: anywhere; max-block-size: 12rem; overflow: auto; }
</style>
