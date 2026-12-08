<script lang="ts">
  import { onMount } from 'svelte';
  import { setHeaderFooter } from '../../engine/commands';
  import { emptyHeaderFooter, type HeaderFooterContent, type HeaderFooterSetup, type PageGeometry } from '../../model/page';
  import type { AppState } from '../../state/app.svelte';

  interface Props {
    app: AppState;
    region: 'header' | 'footer';
    pageIndex: number;
    geometry: PageGeometry;
    setup: HeaderFooterSetup;
  }
  let { app, region, pageIndex, geometry: g, setup }: Props = $props();

  const first = $derived(pageIndex === 0 && setup.differentFirstPage);
  const key = $derived((first ? (region === 'header' ? 'firstHeader' : 'firstFooter') : region) as 'header' | 'footer' | 'firstHeader' | 'firstFooter');
  const content = $derived(setup[key] as HeaderFooterContent);
  let root: HTMLDivElement | undefined = $state();
  let lastInput: HTMLInputElement | null = null;
  let lastSlot: keyof HeaderFooterContent = 'left';

  function update(patch: Partial<HeaderFooterSetup>) {
    app.run(setHeaderFooter({ ...setup, ...patch }), false);
  }
  function setSlot(slot: keyof HeaderFooterContent, value: string) {
    update({ [key]: { ...content, [slot]: value } } as Partial<HeaderFooterSetup>);
  }
  function insertToken(token: string) {
    const input = lastInput ?? root?.querySelector('input');
    if (!input) return;
    const slot = lastSlot;
    const s = input.selectionStart ?? input.value.length;
    const e = input.selectionEnd ?? s;
    const v = input.value.slice(0, s) + token + input.value.slice(e);
    setSlot(slot, v);
    requestAnimationFrame(() => {
      input.focus();
      input.setSelectionRange(s + token.length, s + token.length);
    });
  }
  function done() {
    app.headerFooterEdit = null;
    app.editor?.focus();
  }

  onMount(() => {
    root?.querySelector('input')?.focus();
    const down = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (!root?.contains(t) && !t.closest('.fp-editor-menu')) app.headerFooterEdit = null;
    };
    window.addEventListener('pointerdown', down, true);
    return () => window.removeEventListener('pointerdown', down, true);
  });
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="fp-hf-editing"
  bind:this={root}
  style:top={region === 'header' ? '0' : 'auto'}
  style:bottom={region === 'footer' ? '0' : 'auto'}
  style:height="{region === 'header' ? g.marginTop : g.marginBottom}px"
  onkeydown={(e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      done();
    }
  }}
  onmousedown={(e) => e.stopPropagation()}
>
  <div
    class="slots"
    style:left="{g.marginLeft}px"
    style:right="{g.marginRight}px"
    style:top={region === 'header' ? `${setup.headerMargin * (4 / 3) - 4}px` : 'auto'}
    style:bottom={region === 'footer' ? `${setup.footerMargin * (4 / 3) - 4}px` : 'auto'}
  >
    {#each ['left', 'center', 'right'] as const as slot (slot)}
      <input
        class="slot slot-{slot}"
        aria-label="{region} {slot}"
        placeholder={slot === 'left' ? (first ? `First page ${region}` : region[0].toUpperCase() + region.slice(1)) : ''}
        value={content[slot]}
        oninput={(e) => setSlot(slot, (e.currentTarget as HTMLInputElement).value)}
        onfocus={(e) => {
          lastInput = e.currentTarget as HTMLInputElement;
          lastSlot = slot;
        }}
      />
    {/each}
  </div>
  <div class="opts" class:below={region === 'header'} style:left="{g.marginLeft}px" style:right="{g.marginRight}px">
    <span class="tag">{first ? `First page ${region}` : region === 'header' ? 'Header' : 'Footer'}</span>
    <label class="fp-check"><input type="checkbox" checked={setup.differentFirstPage} onchange={(e) => update({ differentFirstPage: (e.currentTarget as HTMLInputElement).checked })} /> Different first page</label>
    <span class="grow"></span>
    <button type="button" class="lnk" onmousedown={(e) => e.preventDefault()} onclick={() => insertToken('{page}')} title="Inserts the page number">Page #</button>
    <button type="button" class="lnk" onmousedown={(e) => e.preventDefault()} onclick={() => insertToken('{pages}')} title="Inserts the page count">Page count</button>
    <button type="button" class="lnk" onmousedown={(e) => e.preventDefault()} onclick={() => insertToken('{title}')} title="Inserts the document title">Title</button>
    <button type="button" class="lnk" onmousedown={(e) => e.preventDefault()} onclick={() => insertToken('{date}')} title="Inserts today's date when shown">Date</button>
    <button type="button" class="lnk" onclick={() => update({ [key]: emptyHeaderFooter() } as Partial<HeaderFooterSetup>)}>Remove</button>
    <button type="button" class="lnk strong" onclick={done}>Done</button>
  </div>
</div>

<style>
  .fp-hf-editing {
    position: absolute;
    left: 0;
    right: 0;
    background: rgba(26, 115, 232, 0.04);
    border-bottom: 1px dashed #1a73e8;
    z-index: 6;
    cursor: default;
    font-family: var(--fp-font-ui);
  }
  .fp-hf-editing[style*='bottom: 0'] {
    border-bottom: none;
    border-top: 1px dashed #1a73e8;
  }
  .slots {
    position: absolute;
    display: grid;
    grid-template-columns: 1fr 1fr 1fr;
    gap: 6px;
  }
  .slot {
    font: 10pt var(--fp-font-doc);
    color: #000;
    border: 1px solid #c6dafc;
    background: #fff;
    padding: 2px 4px;
    border-radius: 2px;
    min-width: 0;
  }
  .slot:focus {
    outline: 2px solid #1a73e8;
    border-color: transparent;
  }
  .slot-center {
    text-align: center;
  }
  .slot-right {
    text-align: right;
  }
  .opts {
    position: absolute;
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: #3c4043;
    flex-wrap: wrap;
  }
  .opts.below {
    top: 8px;
  }
  .opts:not(.below) {
    bottom: 8px;
  }
  .tag {
    background: #1a73e8;
    color: #fff;
    border-radius: 3px;
    padding: 2px 6px;
  }
  .fp-check {
    color: #3c4043;
    gap: 4px;
  }
  .grow {
    flex: 1;
  }
  .lnk {
    border: none;
    background: #fff;
    color: #1a73e8;
    padding: 2px 6px;
    border-radius: 3px;
    box-shadow: 0 0 0 1px #d2e3fc;
  }
  .lnk:hover {
    background: #e8f0fe;
  }
  .lnk.strong {
    background: #1a73e8;
    color: #fff;
  }
</style>
