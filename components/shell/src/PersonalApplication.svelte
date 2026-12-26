<script lang="ts">
  import {onDestroy} from 'svelte'
  import {ApiError, OUTCOME_UNKNOWN, pluginSettings, shell, type ApplicationSummary} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import {workspaceAddress} from './workspace-route'
  import {checkedEffective, editable, inputFor, levelName, personalValue, type Declaration} from './personal-setting'

  let {organization, application}: {organization:string; application:ApplicationSummary} = $props()
  let open = $state(false)
  let loading = $state(false)
  let saving = $state(false)
  let error = $state('')
  let notice = $state('')
  let path = ''
  let fields = $state.raw<Declaration[]>([])
  let selected = $state('')
  let snapshot = $state.raw<pluginSettings.Snapshot>()
  let effective = $state.raw<pluginSettings.Effective>()
  let draft = $state('')
  let initial = ''
  let readOnly = $state(false)
  let stale = $state(false)
  let pending = $state.raw<pluginSettings.Write>()
  const field = $derived(fields.find(item=>item.id === selected))
  const current = $derived.by(()=>{
    if (!field || !editable(field) || !effective) return null
    try { return checkedEffective(field,effective.values[field.id]) }
    catch { return null }
  })
  const lock = $derived(current && 'locked' in current && current.locked ? current.source : null)
  const bounds = $derived(current && 'min' in current ? current : null)
  const listHelp = $props.id()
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

  // Keep policy changes visible while editing. Never copy effective or unrelated
  // values into a write. The application checks the current policy on every save.
  function watch(signal:AbortSignal) {
    clearTimeout(timer)
    timer = setTimeout(async ()=>{
      if (signal.aborted || stale) return
      if (!saving && !pending) {
        const observed = snapshot
        try {
          const latest = await pluginSettings.readEffectiveSettings({organization,path},{signal})
          if (signal.aborted || stale || saving || pending || snapshot !== observed) return
          const previous = lock
          const active = field && editable(field) ? field : null
          const resolved = active ? checkedEffective(active,latest.values[active.id]) : null
          effective = latest
          if (active && (previous !== lock || readOnly)) select(selected)
          else if (active && observed && draft === initial) {
            draft = initial = inputFor(active,observed.values[active.id],resolved)
          }
        } catch {
          if (signal.aborted || stale || saving || pending || snapshot !== observed) return
          snapshot = effective = undefined
          error = 'Current settings are unavailable. Reload before making changes.'
          return
        }
      }
      if (!signal.aborted) watch(signal)
    },3000)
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
      if (!fields.some(editable)) { select(fields[0]?.id ?? ''); return }
      const [mine, applied] = await Promise.all([
        pluginSettings.readPersonalSettings({organization,path},{signal}),
        pluginSettings.readEffectiveSettings({organization,path},{signal})])
      if (signal.aborted) return
      if (!Number.isSafeInteger(mine.revision) || mine.revision<0 || !mine.values || !applied.values) throw new Error()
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
        const value = clear ? null : personalValue(field,draft,current)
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
        {#if readOnly}
          <p>Manage this setting in {application.label}.</p>
        {:else if effective}
          {#if Array.isArray(current)}
            {#each ['server','organization','personal'] as level}
              {@const entries = current.filter(entry=>entry.source===level)}
              {#if entries.length}
                <details>
                  <summary>{levelName[entries[0].source]} entries ({entries.length})</summary>
                  <pre>{entries.map(entry=>entry.value).join('\n')}</pre>
                </details>
              {/if}
            {/each}
          {:else if current && 'source' in current}
            <p>Current value from {levelName[current.source]} · {Array.isArray(current.value) ? current.value.join(', ') :
              current.value === true ? 'On' : current.value === false ? 'Off' : current.value}</p>
          {:else if bounds}
            <p>Current value · {bounds.value}</p>
            {#if bounds.minSource}<p>Minimum from {levelName[bounds.minSource]} · {bounds.min}</p>{/if}
            {#if bounds.maxSource}<p>Maximum from {levelName[bounds.maxSource]} · {bounds.max}</p>{/if}
          {/if}
          {#if lock}<Status>Locked by {levelName[lock]}. Your personal choice is preserved.</Status>{/if}
          {@const disabled = saving || !!pending || stale || !!lock}
          <form class="fp-form" onsubmit={event=>{event.preventDefault();void save()}}>
            <label>{field.title}
              {#if field.type === 'boolean'}
                <select value={draft} {disabled} onchange={e=>draft=e.currentTarget.value} required>
                  <option value="" disabled>Choose a value</option>
                  <option value="true">On</option><option value="false">Off</option>
                </select>
              {:else if field.type === 'choice'}
                <select value={draft} {disabled} onchange={e=>draft=e.currentTarget.value} required>
                  <option value="" disabled>Choose a value</option>
                  {#each field.choices ?? [] as choice}<option value={choice}>{choice}</option>{/each}
                </select>
              {:else if field.type === 'number'}
                <input type="number" value={draft} min={bounds?.min ?? undefined} max={bounds?.max ?? undefined}
                  step="any" {disabled} required oninput={e=>draft=e.currentTarget.value}>
              {:else if field.type === 'list'}
                <textarea rows="6" aria-describedby={listHelp} bind:value={draft} {disabled}></textarea>
              {:else}
                <textarea rows="2" bind:value={draft} {disabled}></textarea>
              {/if}
            </label>
            {#if field.type === 'list'}<p id={listHelp}>One entry per line, up to 10,000 entries.</p>{/if}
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

<style>
  pre { white-space: pre-wrap; overflow-wrap: anywhere; max-block-size: 12rem; overflow: auto; }
</style>
