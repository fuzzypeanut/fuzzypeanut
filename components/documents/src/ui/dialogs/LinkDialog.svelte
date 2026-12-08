<script lang="ts">
  import Modal from '../controls/Modal.svelte';
  import { linkRangeAt, normalizeUrl, removeLink, setLink } from '../../engine/commands';
  import type { AppState } from '../../state/app.svelte';

  let { app, onclose }: { app: AppState; onclose: () => void } = $props();
  // svelte-ignore state_referenced_locally
  const st = app.ed!;
  const existing = st.selection.empty ? linkRangeAt(st, st.selection.from) : null;
  const sel = existing ?? { from: st.selection.from, to: st.selection.to, href: '' };
  const linkMark = !existing && !st.selection.empty ? (st.doc.resolve(st.selection.from + 1).marks().find((m) => m.type.name === 'link') ?? null) : null;
  let text = $state(st.doc.textBetween(sel.from, sel.to, ' '));
  let href = $state(existing?.href ?? (linkMark?.attrs.href as string | undefined) ?? '');
  const multiBlock = st.doc.textBetween(sel.from, sel.to, '\n').includes('\n');
  const valid = $derived(!!normalizeUrl(href));

  function apply() {
    if (!valid) return;
    onclose();
    app.run(setLink(href, multiBlock ? undefined : text));
  }
</script>

<Modal title={existing ? 'Edit link' : 'Insert link'} {onclose} onsubmit={apply} width={460}>
  {#if !multiBlock}
    <label class="fp-editor-field"><span>Text</span><input class="fp-editor-input" bind:value={text} placeholder="Text to display" /></label>
  {/if}
  <label class="fp-editor-field"
    ><span>Link</span><input class="fp-editor-input" bind:value={href} placeholder="Paste a link or type an email address" type="text" inputmode="url" /></label
  >
  {#if href && !valid}<p class="err">That address can't be used as a link.</p>{/if}
  {#snippet actions()}
    {#if existing}
      <button
        type="button"
        class="fp-btn fp-btn-text"
        onclick={() => {
          onclose();
          app.run(removeLink);
        }}>Remove link</button
      >
    {/if}
    <button type="button" class="fp-btn fp-btn-text" onclick={onclose}>Cancel</button>
    <button type="button" class="fp-btn fp-btn-primary" disabled={!valid} onclick={apply}>Apply</button>
  {/snippet}
</Modal>

<style>
  .err {
    margin: 0;
    color: var(--fp-danger);
    font-size: var(--fp-text-sm);
  }
</style>
