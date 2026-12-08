<script lang="ts">
  import {onDestroy} from 'svelte'
  import {ApiError,pluginConfiguration,type ApplicationSummary,type PluginConfiguration} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Dialog from '../../design-system/src/Dialog.svelte'
  import Status from '../../design-system/src/Status.svelte'

  let {organization,application}: {organization:string; application:ApplicationSummary} = $props()
  let open = $state(false)
  let busy = $state(false)
  let settings = $state<PluginConfiguration>()
  let values = $state<PluginConfiguration['values']>({})
  let submitted = $state<Parameters<typeof pluginConfiguration.write>[2]>()
  let error = $state('')
  let message = $state('')
  const lifetime = new AbortController()
  onDestroy(() => lifetime.abort())

  async function load(path:string) {
    busy = true
    settings = undefined
    submitted = undefined
    error = ''
    message = ''
    open = true
    try {
      const result = await pluginConfiguration.read(organization,path,lifetime.signal)
      const properties = result.schema?.properties
      if (result.schema?.type !== 'object' || result.schema.additionalProperties !== false ||
        !properties || Object.keys(properties).length > 64 || !Number.isSafeInteger(result.revision) ||
        !Object.values(properties).every(field => field && ['string','integer','number','boolean'].includes(field.type)
          && typeof field.title === 'string')) {
        error = 'This application uses a settings schema the Shell cannot display.'
        return
      }
      settings = result
      values = Object.fromEntries(Object.entries(result.values).filter(([name]) => Object.hasOwn(properties,name)))
    } catch {
      if (!lifetime.signal.aborted) error = 'Application settings could not be loaded.'
    } finally { busy = false }
  }

  async function save(path:string) {
    if (!settings || busy) return
    submitted ??= {revision:settings.revision,requestId:crypto.randomUUID(),values:{...values}}
    error = ''
    busy = true
    try {
      const result = await pluginConfiguration.write(organization,path,submitted,lifetime.signal)
      settings.revision = result.revision
      submitted = undefined
      open = false
      message = 'Application settings saved.'
    } catch (failure) {
      if (lifetime.signal.aborted) return
      if (failure instanceof ApiError && failure.status === 409) {
        await load(path)
        error = 'The settings changed. Review the latest values before saving.'
      } else if (failure instanceof ApiError && [400,401,403,404,422].includes(failure.status)) {
        submitted = undefined
        error = 'The application rejected these settings. Check the values and your access.'
      } else {
        error = 'The result is unknown. Retry the same settings to check the request.'
      }
    } finally { busy = false }
  }
</script>

{#if application.configurationPath}
  {@const path = application.configurationPath}
  <Button aria-label={`Configure ${application.label}`} disabled={busy} onclick={() => load(path)}>Configure</Button>
  {#if message}<Status kind="success">{message}</Status>{/if}
  <Dialog bind:open title={`Configure ${application.label}`}>
    {#if error}<Status kind="error">{error}</Status>{/if}
    {#if settings}
      <form class="fp-form" onsubmit={(event) => {event.preventDefault(); void save(path)}}>
        {#each Object.entries(settings.schema.properties) as [name,field] (name)}
          {@const required = settings.schema.required?.includes(name)}
          <label>
            <span>{field.title}</span>
            {#if field.description}<span>{field.description}</span>{/if}
            {#if field['x-secret-reference']}<span>Enter the secret reference. Keep the secret value in the application's secret store.</span>{/if}
            {#if field.type === 'boolean'}
              <select disabled={busy || !!submitted} {required} value={values[name] === undefined ? '' : String(values[name])}
                onchange={(event) => {const value=event.currentTarget.value; if (value==='') delete values[name]; else values[name]=value==='true'}}>
                {#if values[name] === undefined || !required}<option value="">Select a value</option>{/if}
                <option value="true">Yes</option>
                <option value="false">No</option>
              </select>
            {:else if field.type === 'string'}
              <input disabled={busy || !!submitted} {required} type="text" value={String(values[name] ?? '')}
                minlength={field.minLength} maxlength={field.maxLength}
                oninput={(event) => {const value=event.currentTarget.value; if (value==='' && !required) delete values[name]; else values[name]=value}} />
            {:else}
              <input disabled={busy || !!submitted} {required} type="number" value={String(values[name] ?? '')}
                min={field.minimum} max={field.maximum} step={field.type==='integer' ? 1 : 'any'}
                oninput={(event) => {const value=event.currentTarget.valueAsNumber; if (Number.isNaN(value)) delete values[name]; else values[name]=value}} />
            {/if}
          </label>
        {/each}
        <div class="fp-actions"><Button type="submit" primary disabled={busy}>Save settings</Button></div>
      </form>
    {:else if busy}
      <Status kind="loading">Loading application settings…</Status>
    {/if}
  </Dialog>
{/if}
