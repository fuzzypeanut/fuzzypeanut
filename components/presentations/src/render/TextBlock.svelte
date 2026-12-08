<script lang="ts">
  import type { Paragraph, TextBody, Theme } from '../model/types';
  import { runCss, textBodyToHtml } from '../model/text';
  import { cssFontFamily, resolveFont } from '../model/util';
  import TextEditor from './TextEditor.svelte';

  let {
    body,
    theme,
    prompt = '',
    editing = false,
    selectAll = false,
    onready,
    oninput,
  }: {
    body: TextBody;
    theme: Theme;
    prompt?: string;
    editing?: boolean;
    selectAll?: boolean;
    onready?: (root: HTMLElement) => void;
    oninput?: (p: Paragraph[]) => void;
  } = $props();

  const html = $derived(editing ? '' : textBodyToHtml(body, { theme, prompt: prompt || undefined }));
  const style = $derived.by(() => {
    const [t, r, b, l] = body.insets;
    const d = body.defaults;
    const scale = body.fitScale ?? 1;
    return `padding:${t}px ${r}px ${b}px ${l}px;font-family:${cssFontFamily(resolveFont(d.font, theme))};${runCss({ ...d, font: undefined }, theme, scale)}`;
  });
</script>

<div class="fp-text va-{body.vAlign}" class:fp-nowrap={!body.wrap} {style}>
  {#if editing}
    <TextEditor {body} {theme} {selectAll} {onready} {oninput} />
  {:else}
    <div class="fp-text-content">{@html html}</div>
  {/if}
</div>
