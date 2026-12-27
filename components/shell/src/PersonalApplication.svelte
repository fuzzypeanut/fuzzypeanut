<script lang="ts">
  import {onDestroy} from 'svelte'
  import {ApiError, OUTCOME_UNKNOWN, settings, pluginSettings, shell, type ApplicationSummary} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import SettingInput from './SettingInput.svelte'
  import EffectiveSetting from './EffectiveSetting.svelte'
  import {workspaceAddress} from './workspace-route'
  import {checkedEffective, editable, inputFor, levelName, personalValue, type Declaration} from './setting-value'

  let {organization, application}: {organization:string; application:ApplicationSummary} = $props()
  let open = $state(false)
  let loading = $state(false)
  let saving = $state(false)
  let error = $state('')
  let notice = $state('')
  let path = ''
  let fields = $state.raw<Declaration[]>([])
  let selected = $state('')
  let snapshot = $state.raw<pluginSettings.PersonalSnapshot>()
  let effective = $state.raw<pluginSettings.Effective>()
  let draft = $state('')
  let initial = ''
  let readOnly = $state(false)
  let stale = $state(false)
  let pending = $state.raw<pluginSettings.PersonalWrite>()
  const field = $derived(fields.find(item=>item.id === selected))
  const current = $derived.by(()=>{
    if (!field || (!editable(field) && !field.readOnly) || !effective) return null
    try { return checkedEffective(field,effective.values[field.id]) }
    catch { return null }
  })
  const lock = $derived(current && 'locked' in current && current.locked ? current.source : null)
  const bounds = $derived(current && 'min' in current ? current : null)
  const rangeHelp = $props.id()
  const stored = $derived(snapshot?.values[selected])
  let lifetime: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function stop() {
    lifetime?.abort()
    clearTimeout(timer)
  }
  onDestroy(stop)
  $effect(()=>{
    if (open) return
    stop()
    snapshot = effective = pending = undefined
    draft = initial = ''
  })

  function select(id:string) {
    selected = id
    const item = fields.find(f=>f.id===id)
    draft = ''
    readOnly = true
    notice = error = ''
    if (!item || !editable(item) || !snapshot || !effective) return
    try {
      draft = initial = inputFor(item,snapshot.values[id],checkedEffective(item,effective.values[id]))
      readOnly = false
    } catch { error = 'Open the application to review this setting.' }
  }

  async function readSettings(signal:AbortSignal) {
    const [mine, applied] = await Promise.all([
      pluginSettings.readPersonalSettings({organization,path},{signal}),
      pluginSettings.readEffectiveSettings({organization,path},{signal})])
    if (!Number.isSafeInteger(mine.revision) || mine.revision<0 || !mine.values || !applied.values) throw new Error()
    return {mine,applied}
  }

  // Keep policy changes visible while editing. Never copy effective or unrelated
  // values into a write. The application checks the current policy on every save.
  function watch(signal:AbortSignal) {
    clearTimeout(timer)
    timer = setTimeout(async ()=>{
      if (signal.aborted || stale) return
      if (!saving && !pending) {
        const observed = snapshot
        try {
          // Always refresh locks. Read a fresh personal revision only for a clean form,
          // and check again on completion in case the user started typing meanwhile.
          const {mine,applied:latest} = readOnly || draft === initial ? await readSettings(signal) :
            {mine:undefined, applied:await pluginSettings.readEffectiveSettings({organization,path},{signal})}
          if (signal.aborted || stale || saving || pending || snapshot !== observed) return
          const previous = lock
          const active = field && editable(field) ? field : null
          const resolved = active ? checkedEffective(active,latest.values[active.id]) : null
          const refresh = mine && observed && (readOnly || draft === initial) && mine.revision !== observed.revision
          if (refresh) {
            if (mine.revision < observed.revision) throw new Error('Outdated personal settings')
            snapshot = mine
            notice = ''
          }
          effective = latest
          if (active && (refresh || previous !== lock || readOnly)) select(selected)
          else if (active && snapshot && draft === initial) {
            draft = initial = inputFor(active,snapshot.values[active.id],resolved)
          }
        } catch {
          if (signal.aborted || stale || saving || pending || snapshot !== observed) return
          snapshot = effective = undefined
          error = 'Current settings are unavailable. Reload before making changes.'
          return
        }
      }
      if (!signal.aborted) watch(signal)
    },2000)
  }

  async function load() {
    stop()
    const controller = new AbortController()
    lifetime = controller
    const {signal} = controller
    open = loading = true
    saving = stale = false
    pending = undefined
    snapshot = effective = undefined
    notice = error = ''
    fields = []
    try {
      const plugin = application.pluginId
      const info = await shell.readApplicationSettings({organization,plugin},{signal})
      if (signal.aborted) return
      if (!info.path.startsWith('/api/v1/plugins/'+plugin+'/') ||
        info.settings.some(item=>!item.id.startsWith(plugin+'.'))) throw new Error()
      path = info.path
      fields = info.settings.filter(f=>f.levels.includes('personal'))
      if (!fields.some(item=>editable(item) || item.readOnly)) { select(fields[0]?.id ?? ''); return }
      const {mine,applied} = await readSettings(signal)
      if (signal.aborted) return
      snapshot = mine
      effective = applied
      select(fields.find(f=>f.id===selected)?.id ?? fields[0].id)
      watch(signal)
    } catch {
      if (!signal.aborted) error = 'Application settings could not be loaded.'
    } finally { if (!signal.aborted) loading = false }
  }

  async function save(clear = false) {
    const signal = lifetime?.signal
    if (!open || saving || stale || !field || !snapshot || !signal || signal.aborted || readOnly || lock) return
    notice = error = ''
    if (!pending) {
      try {
        const value = personalValue(field,clear ? null : draft,current)
        pending = {revision:snapshot.revision,requestId:crypto.randomUUID(),values:{[field.id]:value}}
      } catch { error = 'Enter a valid value within the permitted range or list size.'; return }
    }
    const command = pending
    saving = true
    clearTimeout(timer)
    try {
      const result = await pluginSettings.writePersonalSettings({organization,path,body:command},{signal})
      if (signal.aborted) return
      if (result.revision !== command.revision+1 || !result.values) throw new ApiError(0,OUTCOME_UNKNOWN)
      pending = undefined
      snapshot = result
      const applied = await pluginSettings.readEffectiveSettings({organization,path},{signal})
      if (signal.aborted) return
      effective = applied
      select(selected)
      if (!error) notice = 'Personal setting saved.'
    } catch (failure) {
      if (signal.aborted) return
      if (!pending) {
        stale = true
        effective = undefined
        error = 'Saved. Reload to see the current policy.'
      } else if (failure instanceof ApiError && failure.code === OUTCOME_UNKNOWN) {
        error = 'The application did not confirm the save. Retry the same change or reload to check.'
      } else {
        pending = undefined
        stale = !(failure instanceof ApiError && failure.status === 400)
        if (failure instanceof ApiError && (failure.status === 401 || failure.status === 403)) {
          snapshot = effective = undefined
        }
        if (failure instanceof ApiError && failure.status === 409 && failure.code === 'LIMIT_CONFLICT') {
          error = 'The allowed range changed. Reload settings to see the current limits.'
        } else {
          error = stale ? 'The setting or your access may have changed. Reload before saving.' : 'The application refused this value.'
        }
      }
    } finally {
      if (!signal.aborted) {
        saving = false
        if (!stale) watch(signal)
      }
    }
  }
</script>

<Button onclick={load}>{application.label} settings</Button>
<Dialog bind:open title={application.label+' settings'}>
  {#if loading}
    <Status kind="loading">Loading settings…</Status>
  {:else}
    {#if error}<Status kind="error">{error}</Status>{/if}
    {#if notice}<Status kind="success">{notice}</Status>{/if}
    {#if !error && !fields.length}<p>This application has no personal settings.</p>{/if}
    {#if field && (snapshot || !fields.some(editable))}
      <div class="fp-form">
        <label>Setting
          <select value={selected} disabled={saving || !!pending || stale} onchange={e=>select(e.currentTarget.value)}>
            {#each fields as option (option.id)}<option value={option.id}>{option.title}</option>{/each}
          </select>
        </label>
        <p>{field.description}</p>
        {#if field.readOnly}
          {#if current && 'source' in current}
            <p>Calculated for your account · {current.value}</p>
          {:else}
            <p>Current value unavailable.</p>
          {/if}
        {:else if readOnly}
          <p>Manage this setting in {application.label}.</p>
        {:else if effective}
          <div id={rangeHelp}>
            <EffectiveSetting item={current} />
            {#if bounds && typeof stored === 'number' && Number.isFinite(stored) && settings.limitConflict(bounds,stored)}
              <p>Your saved choice of {stored} is outside the current range. It will apply again if the range allows it.</p>
            {/if}
          </div>
          {#if lock}<Status>Locked by {levelName[lock]}. Your personal choice is preserved.</Status>{/if}
          {@const disabled = saving || !!pending || stale || !!lock}
          <form class="fp-form" onsubmit={event=>{event.preventDefault();void save()}}>
            <SettingInput {field} {disabled} {bounds} {rangeHelp} bind:draft />
            <div class="fp-actions">
              <Button primary type="submit" {disabled}>Save personal setting</Button>
              <Button disabled={disabled || !snapshot || !Object.hasOwn(snapshot.values,selected)} onclick={()=>save(true)}>
                {field.rule ? 'Use inherited setting' : 'Clear personal setting'}
              </Button>
            </div>
          </form>
        {/if}
      </div>
    {/if}
    {#if pending && !saving}<Button onclick={()=>save()}>Retry the same change</Button>{/if}
    {#if error && !saving}<Button onclick={load}>Reload settings</Button>{/if}
    {#if application.entryDigest}
      <p><a href={workspaceAddress({organization,plugin:application.pluginId,path:'/'})}>Open {application.label}</a></p>
    {/if}
  {/if}
</Dialog>
