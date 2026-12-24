<script lang="ts">
  import {ApiError, appearance, shell, type pluginSettings} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {organization, signIn}: {organization:string; signIn:boolean} = $props()
  let open = $state(false)
  let failure = $state(false)
  let preview = $state.raw<Awaited<ReturnType<typeof read>>>()

  function unavailable(error:unknown) {
    if (error instanceof ApiError && [401,403].includes(error.status)) throw error
    return null
  }

  // Only read the saved server layer. The current workspace's policy and
  // its members' choices are never defaults for a new organization.
  async function read(organization:string, signIn:boolean, signal:AbortSignal) {
    const options = {signal}
    const level = 'server' as const
    const [theme, policy, catalog] = await Promise.all([
      appearance.readServerAppearance({organization},options),
      signIn ? shell.readServerAuthenticationPolicy({organization},options).catch(unavailable) : null,
      shell.listManagedApplications({organization,level},options).catch(unavailable)
    ])
    const applications = []
    let incomplete = !catalog || catalog.unavailable
    for (const app of catalog?.applications ?? []) {
      signal.throwIfAborted()
      const data = await shell.readManagedSettings({organization,level,plugin:app.id},options).catch(unavailable)
      if (!data) { incomplete = true; continue }
      const settings = data.settings.filter(field=>field.levels.includes(level) && !field.private &&
        Object.hasOwn(data.snapshot.values,field.id)).map(field=>({
          id:field.id, title:field.title, value:describe(data.snapshot.values[field.id])
        }))
      if (settings.length) applications.push({...app,settings})
    }
    return {theme:theme.appearance, policy, applications, incomplete}
  }

  function describe(layer:pluginSettings.Layer | pluginSettings.ResourceValues) {
    if (typeof layer==='object' && !Array.isArray(layer)) {
      if ('byResource' in layer) throw new Error('Unexpected personal values')
      if ('value' in layer) return display(layer.value) + (layer.locked ? ' · Locked' : '')
      return [layer.min === undefined ? '' : 'Minimum '+layer.min,
        layer.max === undefined ? '' : 'Maximum '+layer.max].filter(Boolean).join(' · ')
    }
    return display(layer)
  }

  function display(value:pluginSettings.Value) {
    if (Array.isArray(value)) return value.length ? value.join('\n') : 'No entries'
    if (typeof value==='boolean') return value ? 'On' : 'Off'
    return value === '' ? 'Empty text' : String(value)
  }

  $effect(()=>{
    preview = undefined
    failure = false
    if (!open) return
    const controller = new AbortController()
    const {signal} = controller
    void read(organization,signIn,signal).then(data=>{
      if (!signal.aborted) preview = data
    }).catch(()=>{ if (!signal.aborted) failure = true })
    return ()=>controller.abort()
  })
</script>

<Button onclick={()=>open = true}>Preview inherited settings</Button>
<Dialog bind:open title="Defaults for a new organization">
  <p>New organizations inherit these server settings. Some settings take effect only after you install and configure the application.</p>
  {#if failure}
    <Status kind="error">Server settings could not be verified. Close the preview and try again.</Status>
  {:else if preview}
    <h3>Theme and font</h3>
    {#if preview.theme}
      {@const brand = preview.theme.branding}
      <p><bdi>{brand.name}</bdi> · {brand.font==='serif' ? 'Serif' : brand.font==='sans' ? 'Sans serif' : 'System'}{preview.theme.allowOverrides ? '' : ' · Locked'}</p>
    {:else}<p>No server theme or font set.</p>{/if}
    {#if signIn}
      <h3>Sign-in</h3>
      {#if !preview.policy}<Status kind="error">Sign-in policy unavailable.</Status>
      {:else if preview.policy.restricted}
        <p>Allowed providers · {preview.policy.providers.filter(p=>p.enabled && p.allowed).map(p=>p.id).join(', ') || 'None enabled'}</p>
      {:else}<p>All enabled providers are allowed.</p>{/if}
    {/if}
    <h3>Application defaults</h3>
    <p>Only applications you can inspect in this workspace are included.</p>
    {#if preview.incomplete}<Status kind="error">Some application settings are unavailable.</Status>
    {:else if !preview.applications.length}<p>No saved application defaults to show.</p>{/if}
    {#each preview.applications as app (app.id)}
      <h4><bdi>{app.label}</bdi></h4>
      <dl>
        {#each app.settings as item (item.id)}
          <dt>{item.title}</dt><dd>{item.value}</dd>
        {/each}
      </dl>
    {/each}
  {:else}<Status kind="loading">Reading saved settings…</Status>{/if}
</Dialog>

<style>
  dd { margin: .25rem 0 1rem; max-block-size: 12rem; overflow: auto; white-space: pre-wrap; }
  dt, dd, h4, p { overflow-wrap: anywhere; }
</style>
