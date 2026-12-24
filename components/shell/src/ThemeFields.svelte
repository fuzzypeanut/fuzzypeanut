<script lang="ts">
  import core from '../../../contracts/settings/core-appearance-v1.json'
  import Button from '../../design-system/src/Button.svelte'
  import {defaultTheme, fonts, ocean, type Theme} from '../../design-system/src/theme'

  let {draft = $bindable(), disabled, fontLabel}: {
    draft: Theme; disabled: boolean; fontLabel: string
  } = $props()
  const modes = ['light', 'dark'] as const
</script>

<div class="fp-actions">
  <Button {disabled} onclick={() => draft = structuredClone(defaultTheme)}>Use FuzzyPeanut</Button>
  <Button {disabled} onclick={() => draft = structuredClone(ocean)}>Use Ocean</Button>
</div>
<label class="fp-field" data-setting={core.palette.id}>Theme name
  <input class="fp-input" required maxlength="80" {disabled} bind:value={draft.name}>
</label>
<label class="fp-field" data-setting={core.font.id}>{fontLabel}
  <select {disabled} value={draft.font ?? 'system'} onchange={event => draft.font = event.currentTarget.value as Theme['font']}>
    {#each fonts as font}<option value={font}>{font === 'system' ? 'System' : font === 'sans' ? 'Sans serif' : 'Serif'}</option>{/each}
  </select>
</label>
{#each modes as mode}
  <div class="fp-form-row">
    <label class="fp-field">{mode === 'light' ? 'Light' : 'Dark'} accent
      <input type="color" {disabled} bind:value={draft[mode].accent}>
    </label>
    <label class="fp-field">{mode === 'light' ? 'Light' : 'Dark'} accent text
      <input type="color" {disabled} bind:value={draft[mode].onAccent}>
    </label>
  </div>
{/each}
