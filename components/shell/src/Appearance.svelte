<script lang="ts">
  import core from '../../../contracts/settings/core-appearance-v1.json'
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import {defaultTheme, fonts, ocean, themeFromJson, type Font, type Theme} from '../../design-system/src/theme'
  import AppearancePolicy from './AppearancePolicy.svelte'
  import type {EffectiveAppearance} from './appearance-policy'
  let {selected, custom, typography, policy, save}: {
    selected: string; custom: Theme | null; typography: Font; policy: EffectiveAppearance | null | undefined
    save: (selected: string, custom: Theme | null, typography: Font) => void
  } = $props()
  const allowed = $derived(policy?.allowOverrides === true)
  let error = $state('')
  let draft = $state<Theme | null>(null)
  let preview = $state<'light' | 'dark'>('light')
  let input = $state('')
  let sample = $derived(draft ?? custom ?? (selected === 'ocean' ? ocean : defaultTheme))

  function validate(text: string) {
    error = ''
    draft = null
    try { draft = themeFromJson(text) }
    catch (failure) { error = failure instanceof Error ? failure.message : 'The theme could not be read.' }
  }
  async function importFile(event: Event) {
    const field = event.currentTarget as HTMLInputElement
    const file = field.files?.[0]
    field.value = ''
    if (!file) return
    if (file.size > 4096) { error = 'Theme files may be at most 4 KiB.'; draft = null; return }
    try { input = await file.text(); validate(input) }
    catch { draft = null; error = 'The theme could not be read.' }
  }
  function exportTheme() {
    const url = URL.createObjectURL(new Blob([JSON.stringify(sample, null, 2) + '\n'], {type:'application/json'}))
    const link = document.createElement('a')
    link.href = url
    link.download = 'fuzzypeanut-theme.json'
    link.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
</script>

<AppearancePolicy {policy} />
<label class="fp-field" data-setting={core.palette.id}>{core.palette.title}
  <select value={allowed ? selected : 'policy'} onchange={event => save(event.currentTarget.value, null, typography)} disabled={!allowed}>
    {#if allowed}
      <option value="default">{policy?.branding?.name ?? 'FuzzyPeanut'}</option>
      <option value="ocean">Ocean</option>
      {#if custom}<option value="custom">Custom · {custom.name}</option>{/if}
    {:else}
      <option value="policy">{policy?.branding?.name ?? 'FuzzyPeanut'}</option>
    {/if}
  </select>
</label>
<label class="fp-field" data-setting={core.font.id}>{core.font.title}
  <select value={allowed ? typography : policy?.branding?.font ?? 'system'} onchange={event => save(selected, custom, event.currentTarget.value as Font)} disabled={!allowed}>
    {#each fonts as font}<option value={font}>{font === 'system' ? 'System' : font === 'sans' ? 'Sans serif' : 'Serif'}</option>{/each}
  </select>
</label>
{#if allowed}
  <details class="fp-menu">
    <summary>Custom palette</summary>
    <label class="fp-field">Import theme JSON<input type="file" accept="application/json,.json" onchange={importFile}></label>
    <label class="fp-field">Theme JSON<textarea rows="6" maxlength="4096" bind:value={input} oninput={() => validate(input)}></textarea></label>
    <div class="fp-actions">
      <Button onclick={() => {input = JSON.stringify(sample, null, 2); validate(input)}}>Edit current palette</Button>
      <Button primary disabled={!draft} onclick={() => {if (draft) save('custom', draft, typography)}}>Apply palette</Button>
      <Button onclick={exportTheme}>Export palette</Button>
    </div>
    {#if error}<Status kind="error">{error}</Status>{/if}
    <label class="fp-inline-field">Palette preview
      <select bind:value={preview}><option value="light">Light</option><option value="dark">Dark</option></select>
    </label>
    <div class="fp-theme-preview fp-card" data-theme={preview}
      style:--accent={sample[preview].accent} style:--on-accent={sample[preview].onAccent}>
      <Button primary onclick={exportTheme}>Download this palette</Button>
    </div>
  </details>
  <Button onclick={() => {draft = null; input = ''; error = ''; save('default', null, 'system')}}>Reset theme and typography</Button>
{/if}
