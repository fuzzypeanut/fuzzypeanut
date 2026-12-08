<script lang="ts">
  import type { App } from './state.svelte';
  import Icon from './Icon.svelte';
  import { fx, caret as caretIcon } from './icons';
  import { getAssist } from './assist';
  import AssistPopup from './AssistPopup.svelte';
  import { rangeText } from '../model/a1';

  let { app }: { app: App } = $props();
  let nameText = $state('');
  let nameFocused = $state(false);
  let el: HTMLTextAreaElement = $state()!;
  let expanded = $state(false);
  let assistIndex = $state(0);

  $effect(() => {
    const t = app.nameBoxText();
    if (!nameFocused) nameText = t;
  });

  const shown = $derived.by(() => {
    void app.version;
    if (app.editor) return app.editor.text;
    const { row, col } = app.sel.active;
    return app.wb.inputText(app.sheetId, row, col);
  });

  const barEditing = $derived(app.editor?.origin === 'bar');
  const assist = $derived(barEditing && app.editor ? getAssist(app.editor.text, app.editor.caret) : null);
  $effect(() => {
    void assist?.suggestions.length;
    assistIndex = 0;
  });

  // keep caret in sync when the text changes from elsewhere (point mode)
  $effect(() => {
    const ed = app.editor;
    if (!ed || ed.origin !== 'bar' || !el) return;
    if (el.value !== ed.text) {
      el.value = ed.text;
      el.setSelectionRange(ed.caret, ed.caret);
    }
  });

  function onFocus() {
    if (!app.editor) app.startEdit(undefined, 'bar');
    else if (app.editor.origin !== 'bar') app.editor.origin = 'bar';
  }

  function accept(name: string) {
    const ed = app.editor;
    if (!ed || !assist) return;
    const text = ed.text.slice(0, assist.prefixStart) + name + '(' + ed.text.slice(ed.caret);
    const c = assist.prefixStart + name.length + 1;
    app.setEditText(text, c);
    el.value = text;
    el.setSelectionRange(c, c);
  }

  function onKey(e: KeyboardEvent) {
    if (!app.editor) return;
    if (assist?.suggestions.length) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = assist.suggestions.length;
        assistIndex = (assistIndex + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
        return;
      }
      if (e.key === 'Tab' || e.key === 'Enter') {
        e.preventDefault();
        accept(assist.suggestions[assistIndex].name);
        return;
      }
    }
    if (e.key === 'Enter' && !e.altKey) {
      e.preventDefault();
      if (app.commitEdit(e.shiftKey ? 'up' : 'down', e.ctrlKey || e.metaKey)) app.focusGrid();
    } else if (e.key === 'Enter' && e.altKey) {
      e.preventDefault();
      const s = el.selectionStart;
      const text = el.value.slice(0, s) + '\n' + el.value.slice(el.selectionEnd);
      app.setEditText(text, s + 1);
      el.value = text;
      el.setSelectionRange(s + 1, s + 1);
    } else if (e.key === 'Tab') {
      e.preventDefault();
      if (app.commitEdit(e.shiftKey ? 'left' : 'right')) app.focusGrid();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      app.cancelEdit();
      app.focusGrid();
    } else if (e.key === 'F4') {
      e.preventDefault();
      app.toggleAbsolute();
    }
  }

  function nameKey(e: KeyboardEvent) {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (app.goTo(nameText)) {
        (e.currentTarget as HTMLInputElement).blur();
        app.focusGrid();
      }
    } else if (e.key === 'Escape') {
      nameText = app.nameBoxText();
      (e.currentTarget as HTMLInputElement).blur();
      app.focusGrid();
    }
  }

  function namesMenu(e: MouseEvent) {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const names = app.namedRanges();
    app.menu = {
      x: r.left - 100,
      y: r.bottom + 2,
      items: [
        ...(names.length
          ? names.map((n) => ({ label: `${n.name}   ${rangeText(n.rect, app.wb.sheetNameById(n.sheetId))}`, action: () => app.goTo(n.name) }))
          : [{ label: 'No named ranges', disabled: true }]),
        { separator: true },
        { label: 'Manage named ranges', action: () => (app.panel = 'names') },
      ],
    };
  }
</script>

<div class="fbar" class:expanded>
  <div class="namebox">
    <input
      aria-label="Name box"
      data-testid="name-box"
      bind:value={nameText}
      onfocus={(e) => {
        nameFocused = true;
        (e.currentTarget as HTMLInputElement).select();
      }}
      onblur={() => {
        nameFocused = false;
        nameText = app.nameBoxText();
      }}
      onkeydown={nameKey}
    />
    <button class="nb-drop" aria-label="Named ranges" onclick={namesMenu}><Icon path={caretIcon} size={16} /></button>
  </div>
  <span class="sep"></span>
  <span class="fx" aria-hidden="true"><Icon path={fx} size={18} /></span>
  <textarea
    bind:this={el}
    class="input"
    data-testid="formula-input"
    aria-label="Formula bar"
    spellcheck="false"
    value={shown}
    readonly={app.readOnly}
    onfocus={onFocus}
    oninput={() => app.setEditText(el.value, el.selectionStart)}
    onkeyup={() => {
      if (app.editor && app.editor.caret !== el.selectionStart) app.editor.caret = el.selectionStart;
    }}
    onclick={() => {
      if (app.editor) app.editor.caret = el.selectionStart;
    }}
    onkeydown={onKey}
    rows="1"
  ></textarea>
  <button class="expand" aria-label={expanded ? 'Collapse formula bar' : 'Expand formula bar'} onclick={() => (expanded = !expanded)}>
    <span style="display:inline-block;transform:rotate({expanded ? 180 : 0}deg)"><Icon path={caretIcon} size={18} /></span>
  </button>
</div>
{#if assist && el}
  {@const r = el.getBoundingClientRect()}
  <AssistPopup {assist} index={assistIndex} x={r.left} y={r.bottom + 2} onpick={accept} />
{/if}

<style>
  .fbar {
    display: flex;
    align-items: stretch;
    height: 28px;
    border-top: 1px solid var(--color-border);
    border-bottom: 1px solid var(--color-border);
    background: var(--color-bg);
    flex: none;
  }
  .fbar.expanded {
    height: 92px;
  }
  .namebox {
    display: flex;
    align-items: center;
    width: 112px;
    padding-left: var(--space-3);
  }
  .namebox input {
    width: 100%;
    min-width: 0;
    height: 24px;
    border: 0;
    background: transparent;
    font-size: var(--text-md);
    padding: 0 var(--space-2);
  }
  .namebox input:focus {
    outline: 2px solid var(--color-focus);
    border-radius: var(--radius-sm);
  }
  .nb-drop {
    border: 0;
    background: none;
    color: var(--color-text-muted);
    cursor: pointer;
    padding: 0;
  }
  .sep {
    width: 1px;
    background: var(--color-border);
    margin: 4px var(--space-2);
  }
  .fx {
    display: grid;
    place-items: center;
    color: var(--color-text-muted);
    padding: 0 var(--space-2);
  }
  .input {
    flex: 1;
    border: 0;
    outline: none;
    resize: none;
    padding: 5px var(--space-2);
    font-size: var(--text-md);
    line-height: 18px;
    background: transparent;
    white-space: pre;
    overflow: hidden;
  }
  .expanded .input {
    white-space: pre-wrap;
    overflow: auto;
  }
  .expand {
    border: 0;
    background: none;
    color: var(--color-text-muted);
    cursor: pointer;
    padding: 0 var(--space-3);
  }
</style>
