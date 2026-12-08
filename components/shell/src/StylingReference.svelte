<script lang="ts">
  import Button from '../../design-system/src/Button.svelte'
  import Status from '../../design-system/src/Status.svelte'
  import Toolbar from '../../design-system/src/Toolbar.svelte'

  let theme = $state('system')
  let density = $state('standard')
  let count = $state(0)
  const html = '<button class="fp-button" data-variant="primary" type="button">Add sample</button>'
  const svelte = '<Button primary onclick={add}>Add sample</Button>'
  const tokens = [
    ['--fp-color-surface', 'Control and panel background'],
    ['--fp-color-text', 'Primary text'],
    ['--fp-color-accent', 'Primary action background'],
    ['--fp-color-on-accent', 'Text on the primary action'],
    ['--fp-color-focus', 'Keyboard focus indicator'],
    ['--fp-control-height', 'Minimum control height'],
    ['--fp-row-padding', 'Density-dependent cell padding'],
  ]
</script>

<section aria-labelledby="styling-heading">
  <h2 id="styling-heading">Public styling reference</h2>
  <Toolbar label="Local preview settings">
    <label>Preview appearance
      <select bind:value={theme}>
        <option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option>
      </select>
    </label>
    <label>Preview density
      <select bind:value={density}>
        <option value="compact">Compact</option><option value="standard">Standard</option><option value="comfortable">Comfortable</option>
      </select>
    </label>
  </Toolbar>
  <div class="fp-theme-preview fp-card" data-theme={theme} data-density={density}>
    <div class="fp-actions" role="group" aria-label="Equivalent button examples">
      <button class="fp-button" data-variant="primary" type="button" onclick={() => count++}>Add sample (HTML)</button>
      <Button primary onclick={() => count++}>Add sample (Svelte)</Button>
      <Button disabled>Unavailable action</Button>
    </div>
    <Status kind={count ? 'success' : 'empty'}>{count ? count + ' samples added.' : 'No samples added.'}</Status>
    <details class="fp-menu">
      <summary class="fp-button">Sample actions</summary>
      <div role="group" aria-label="Sample actions"><Button onclick={() => count = 0}>Reset samples</Button></div>
    </details>
    <div class="fp-table-wrap">
      <table class="fp-table">
        <caption>Semantic token examples</caption>
        <thead><tr><th scope="col">Token</th><th scope="col">Role</th></tr></thead>
        <tbody>
          {#each tokens as [token, role] (token)}
            <tr><th scope="row"><code>{token}</code></th><td>{role}</td></tr>
          {/each}
        </tbody>
      </table>
    </div>
  </div>
  <details class="fp-menu">
    <summary>Plain HTML and Svelte markup</summary>
    <p>HTML</p><pre><code>{html}</code></pre>
    <p>Svelte</p><pre><code>{svelte}</code></pre>
  </details>
  <p>Label inputs and icon actions. Use native buttons and links, keep visible focus, and connect invalid fields to their explanatory text. For a modal, use an accessible title and return focus to the opening action.</p>
</section>

<style>
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  table { overflow-wrap: anywhere; }
</style>
