<script lang="ts">
  import {onDestroy} from 'svelte'
  import {ApiError, shell, type pluginSettings} from '../../sdk-typescript/src/index'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import {levelName} from './setting-value'

  // The parent recreates this component for another member, application or setting.
  let {organization, member, plugin, setting, test}: {organization:string; member:string; plugin:string
    setting:string; test:NonNullable<shell.SettingDeclaration['test']>} = $props()
  let inputs = $state<Record<string,string>>({})
  let answer = $state.raw<pluginSettings.TestAnswer>()
  let error = $state('')
  let busy = $state(false)
  let request: AbortController | undefined
  onDestroy(()=>request?.abort())

  function clear() {
    request?.abort()
    busy = false
    error = ''
    answer = undefined
  }

  async function run(event: SubmitEvent) {
    event.preventDefault()
    if (busy) return
    clear()
    request = new AbortController()
    const {signal} = request
    const filled = Object.fromEntries(test.inputs.map(input=>[input.id,(inputs[input.id] ?? '').trim()]).filter(([,value])=>value))
    busy = true
    try {
      const result = await shell.runApplicationTest({organization,member,plugin,setting,body:{inputs:filled}},{signal})
      if (!signal.aborted) answer = result
    } catch (failure) {
      if (!signal.aborted) error = failure instanceof ApiError && failure.status===400
        ? 'Check the values and try again.' : 'The check is unavailable. Check your access and try again.'
    } finally {
      if (!signal.aborted) busy = false
    }
  }
</script>

<section aria-label={test.title}>
  <h3>{test.title}</h3>
  <p>{test.description}</p>
  <form onsubmit={run}>
    {#each test.inputs as input (input.id)}
      <label>{input.title}{input.optional ? ' (optional)' : ''}
        <input bind:value={inputs[input.id]} oninput={clear} required={!input.optional} maxlength={input.maxLength}
          autocomplete="off" spellcheck="false">
      </label>
    {/each}
    <div class="fp-actions"><Button type="submit" disabled={busy}>Run check</Button></div>
  </form>
  {#if busy}<Status kind="loading">Checking…</Status>{/if}
  {#if error}<Status kind="error">{error}</Status>{/if}
  {#if answer}
    <div role="status">
      <p><strong>{answer.result}</strong></p>
      {#if answer.details.length}
        <ul>
          {#each answer.details as detail}
            <li>{detail.text}{detail.source ? ' · ' + levelName[detail.source] : ''}{#if detail.since}
              · Added <time datetime={detail.since}>{new Date(detail.since).toLocaleString()}</time>{/if}</li>
          {/each}
        </ul>
      {/if}
    </div>
  {/if}
</section>

<style>
  section, form { display: grid; gap: .75rem; }
  label { display: grid; gap: .25rem; min-width: 0; }
  input { min-width: 0; max-width: 100%; }
  p, li { overflow-wrap: anywhere; }
</style>
