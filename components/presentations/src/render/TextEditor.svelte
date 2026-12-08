<script lang="ts">
  import { onMount } from 'svelte';
  import type { Paragraph, TextBody, Theme } from '../model/types';
  import { paragraphsFromDom, textBodyToHtml } from '../model/text';

  let {
    body,
    theme,
    selectAll = false,
    onready,
    oninput,
  }: {
    body: TextBody;
    theme: Theme;
    selectAll?: boolean;
    onready?: (root: HTMLElement) => void;
    oninput?: (paragraphs: Paragraph[]) => void;
  } = $props();

  let root: HTMLDivElement;

  onMount(() => {
    root.innerHTML = textBodyToHtml(body, { theme });
    root.focus({ preventScroll: true });
    const sel = window.getSelection();
    if (sel) {
      const r = document.createRange();
      r.selectNodeContents(root);
      if (!selectAll) r.collapse(false);
      sel.removeAllRanges();
      sel.addRange(r);
    }
    onready?.(root);
  });

  function handleInput() {
    oninput?.(paragraphsFromDom(root));
  }

  function handlePaste(e: ClipboardEvent) {
    // Paste as plain text so foreign HTML never enters the model.
    const text = e.clipboardData?.getData('text/plain');
    if (text === undefined) return;
    e.preventDefault();
    if (!text) return;
    document.execCommand('insertText', false, text.replace(/\r\n/g, '\n'));
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
  }
</script>

<div
  bind:this={root}
  class="fp-text-content fp-editing"
  contenteditable="true"
  role="textbox"
  aria-multiline="true"
  tabindex="0"
  spellcheck="true"
  oninput={handleInput}
  onpaste={handlePaste}
  ondrop={handleDrop}
></div>
