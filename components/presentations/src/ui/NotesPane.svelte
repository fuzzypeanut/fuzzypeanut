<script lang="ts">
  import { ed } from '../editor/store.svelte';
  import * as C from '../model/commands';

  const slide = $derived(ed.slide);
  let text = $state('');
  let focused = $state(false);
  let lastSlide = '';
  let key = 'notes';

  $effect(() => {
    const s = slide;
    if (s.id !== lastSlide || !focused) {
      text = s.notes;
      if (s.id !== lastSlide) key = `notes-${s.id}-${Date.now()}`;
      lastSlide = s.id;
    }
  });

  function oninput() {
    ed.exec('Edit speaker notes', C.setNotes(slide.id, text), { coalesce: key });
  }

  let dragging = false;
  function startResize(e: PointerEvent) {
    dragging = true;
    const startY = e.clientY;
    const startH = ed.ui.notesHeight;
    const move = (ev: PointerEvent) => {
      if (!dragging) return;
      ed.ui.notesHeight = Math.max(48, Math.min(window.innerHeight * 0.6, startH - (ev.clientY - startY)));
    };
    const up = () => {
      dragging = false;
      ed.savePrefs();
      window.removeEventListener('pointermove', move);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
  }
</script>

<div class="notes" style="height:{ed.ui.notesHeight}px">
  <div class="grip" role="separator" aria-orientation="horizontal" aria-label="Resize speaker notes" onpointerdown={startResize}></div>
  <textarea
    bind:value={text}
    {oninput}
    onfocus={() => {
      focused = true;
      ed.focusArea = 'notes';
    }}
    onblur={() => {
      focused = false;
      ed.history.seal();
    }}
    placeholder="Click to add speaker notes"
    aria-label="Speaker notes"
    data-testid="notes"
    spellcheck="true"
    readonly={ed.readOnly}
  ></textarea>
</div>

<style>
  .notes {
    position: relative;
    flex: none;
    border-top: 1px solid var(--c-border);
    background: var(--c-surface);
    display: flex;
  }
  .grip {
    position: absolute;
    left: 0;
    right: 0;
    top: -4px;
    height: 8px;
    cursor: ns-resize;
    z-index: 2;
  }
  textarea {
    flex: 1;
    resize: none;
    border: 0;
    outline: none;
    background: transparent;
    color: var(--c-text);
    font: inherit;
    font-size: var(--fs-md);
    line-height: 1.5;
    padding: var(--sp-3) var(--sp-5);
  }
</style>
