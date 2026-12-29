<script lang="ts">
  import {onDestroy, onMount} from 'svelte'
  import {shell, type pluginSettings} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import {followSettingsList, type SettingsListState} from './settings-list'
  import SettingsListStatus from './SettingsListStatus.svelte'
  import {checkedEffective} from './setting-value'
  import EffectiveSetting from './EffectiveSetting.svelte'
  import SettingTest from './SettingTest.svelte'

  let {organization, actor}: {organization:string; actor:string} = $props()
  let applications = $state.raw<shell.ListDiagnosticApplicationsResponse['applications']>([])
  let listState = $state<SettingsListState>('complete')
  let member = $state('')
  let plugin = $state('')
  let busy = $state(false)
  let error = $state('')
  let result = $state.raw<shell.ReadApplicationDiagnosisResponse>()
  let selected = $state('')
  let resource = $state('')
  let filter = $state('')
  let request: AbortController | undefined
  const field = $derived(result?.settings.find(item=>item.id===selected))
  const value = $derived(result?.diagnosis.values[selected])
  const resources = $derived(field?.perResource && !field.private && value && 'byResource' in value ? value.byResource : undefined)
  const matches = $derived(resources ? Object.keys(resources).filter(id=>id.includes(filter)) : [])

  // Discovery checks the viewer's grants without reading any member's values.
  const follower = followSettingsList(signal=>shell.listDiagnosticApplications({organization,member:actor},{signal}),
    (found,state)=>{ applications = found; listState = state })
  onMount(()=>{void follower.reload()})
  onDestroy(()=>{follower.stop(); request?.abort()})

  // An open report only checks access. Reading values again requires an
  // explicit action, so a background refresh cannot generate extra views.
  $effect(()=>{
    if (!result) return
    const check = {organization,member:member.toLowerCase(),plugin}
    const controller = new AbortController()
    const {signal} = controller
    let timer: ReturnType<typeof setTimeout>
    async function refresh() {
      try {
        const current = await shell.listDiagnosticApplications(check,{
          signal:AbortSignal.any([signal,AbortSignal.timeout(1800)])
        })
        if (signal.aborted) return
        if (current.applications.some(app=>app.id===check.plugin)) {
          timer = setTimeout(refresh,2000)
          return
        }
      } catch { if (signal.aborted) return }
      clear()
      error = 'Access could not be verified. The settings have been cleared.'
    }
    timer = setTimeout(refresh,2000)
    return ()=>{controller.abort(); clearTimeout(timer)}
  })

  function clear() {
    request?.abort()
    busy = false
    error = selected = resource = filter = ''
    result = undefined
  }

  async function view(event: SubmitEvent) {
    event.preventDefault()
    if (!plugin || !member || busy) return
    clear()
    request = new AbortController()
    const {signal} = request
    busy = true
    try {
      const response = await shell.readApplicationDiagnosis({organization,member:member.toLowerCase(),plugin},{signal})
      if (signal.aborted) return
      selected = response.settings[0].id
      result = response
    } catch {
      if (!signal.aborted) error = 'Settings unavailable. Check the account ID, selected workspace and your access.'
    } finally {
      if (!signal.aborted) busy = false
    }
  }
</script>

{#if applications.length || listState==='retrying' || listState==='unavailable'}
  <section class="fp-panel" aria-label="Member settings">
    <h2>Member settings</h2>
    {#if applications.length}
      <p>Inspect effective settings for one member of this workspace. Private settings show only whether a value is set.</p>
      <form onsubmit={view}>
        <label>Member account ID
          <input bind:value={member} oninput={clear} required maxlength="36" autocomplete="off" spellcheck="false"
            pattern={'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'}>
        </label>
        <label>Application
          <select bind:value={plugin} onchange={clear} required>
            <option value="">Choose an application</option>
            {#each applications as app (app.id)}<option value={app.id}>{app.label}</option>{/each}
          </select>
        </label>
        <div class="fp-actions">
          <Button type="submit" primary disabled={busy || !member || !plugin}>View settings</Button>
          {#if busy || result || error}
            <Button onclick={()=>{clear(); member = plugin = ''}}>Clear</Button>
          {/if}
        </div>
      </form>
    {/if}
    <SettingsListStatus list={listState} subject="applications" action="Reload applications" reload={()=>{void follower.reload()}} />
    {#if busy}<Status kind="loading">Checking access and reading settings…</Status>{/if}
    {#if error}<Status kind="error">{error}</Status>{/if}
    {#if result && field}
      <div role="region" aria-label="Effective settings">
        <label>Setting
          <select bind:value={selected} onchange={()=>{resource = filter = ''}}>
            {#each result.settings as item (item.id)}<option value={item.id}>{item.title}</option>{/each}
          </select>
        </label>
        <p>{field.description}</p>
        {#if field.private}
          {#if value && 'private' in value}
            <p>{value.set ? 'Private value set.' : 'No private value set.'}</p>
          {:else}<Status kind="error">Private setting unavailable.</Status>{/if}
        {:else if resources}
          {#if Object.keys(resources).length > 50}
            <label>Filter resource IDs<input bind:value={filter} oninput={()=>resource = ''}></label>
          {/if}
          {#if matches.length}
            <label>Resource
              <select bind:value={resource}>
                <option value="">Choose a resource</option>
                {#each matches as id (id)}<option value={id}>{id}</option>{/each}
              </select>
            </label>
            {#if resource}<EffectiveSetting item={checkedEffective(field,resources[resource])} />{/if}
          {:else}<Status kind="empty">No matching resources.</Status>{/if}
        {:else if !value || !('private' in value)}
          <EffectiveSetting item={checkedEffective(field,value)} measured={field.readOnly} />
        {/if}
        {#if field.test}
          {#key selected}
            <SettingTest {organization} member={member.toLowerCase()} {plugin} setting={selected} test={field.test} />
          {/key}
        {/if}
      </div>
    {/if}
  </section>
{/if}

<style>
  form, [role="region"] { display: grid; gap: .75rem; margin-top: 1rem; }
  label { display: grid; gap: .25rem; min-width: 0; }
  input, select { min-width: 0; max-width: 100%; }
  p { overflow-wrap: anywhere; }
</style>
