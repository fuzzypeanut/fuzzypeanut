<script lang="ts">
  /* Keyboard shortcuts list and "Search the menus" palette. */
  import Modal from '../controls/Modal.svelte';
  import { allCommands, execute, isEnabled, shortcutOf, type CommandDef } from '../../commands/registry';
  import type { AppState, DialogState } from '../../state/app.svelte';
  import { formatKeys } from '../../commands/registry';

  let { app, dialog, onclose }: { app: AppState; dialog: DialogState; onclose: () => void } = $props();
  let q = $state('');
  let sel = $state(0);

  const EXTRA: [string, string, string][] = [
    ['Text editing', 'Line break', 'Shift-Enter'],
    ['Text editing', 'Indent list item / next table cell', 'Tab'],
    ['Text editing', 'Outdent list item / previous table cell', 'Shift-Tab'],
    ['Text editing', 'Select all', 'Mod-a'],
    ['Text editing', 'Paste without formatting', 'Mod-Shift-v'],
    ['Comments', 'Post comment / reply', 'Mod-Enter'],
  ];

  const shortcutGroups = $derived.by(() => {
    const groups = new Map<string, { label: string; keys: string }[]>();
    const needle = q.trim().toLowerCase();
    const push = (g: string, label: string, keys: string) => {
      if (needle && !label.toLowerCase().includes(needle)) return;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g)!.push({ label, keys });
    };
    for (const c of allCommands()) if (c.keys || c.displayKeys) push(c.group, c.label, shortcutOf(c));
    for (const [g, l, k] of EXTRA) push(g, l, formatKeys(k));
    return [...groups.entries()];
  });

  const results = $derived.by((): CommandDef[] => {
    const needle = q.trim().toLowerCase();
    const list = allCommands().filter((c) => !c.hidden);
    if (!needle) return list.filter((c) => isEnabled(app, c.id)).slice(0, 12);
    const words = needle.split(/\s+/);
    return list
      .filter((c) => words.every((w) => `${c.group} ${c.label}`.toLowerCase().includes(w)))
      .sort((a, b) => Number(b.label.toLowerCase().startsWith(needle)) - Number(a.label.toLowerCase().startsWith(needle)))
      .slice(0, 30);
  });

  function run(c: CommandDef) {
    if (!isEnabled(app, c.id)) return;
    onclose();
    requestAnimationFrame(() => execute(app, c.id));
  }
</script>

{#if dialog.kind === 'shortcuts'}
  <Modal title="Keyboard shortcuts" {onclose} width={720}>
    <input class="fp-editor-input" placeholder="Search keyboard shortcuts" aria-label="Search keyboard shortcuts" bind:value={q} />
    <div class="sc">
      {#each shortcutGroups as [group, items] (group)}
        <section>
          <h3>{group}</h3>
          <dl>
            {#each items as it (it.label)}
              <dt>{it.label}</dt>
              <dd><kbd>{it.keys}</kbd></dd>
            {/each}
          </dl>
        </section>
      {:else}
        <p class="none">No shortcuts match.</p>
      {/each}
    </div>
  </Modal>
{:else}
  <Modal title="Search the menus" {onclose} width={560}>
    <input
      class="fp-editor-input"
      placeholder="Search the menus (Alt+/)"
      aria-label="Search the menus"
      role="combobox"
      aria-expanded="true"
      aria-controls="fp-palette-list"
      bind:value={q}
      oninput={() => (sel = 0)}
      onkeydown={(e) => {
        if (e.key === 'ArrowDown') {
          sel = Math.min(results.length - 1, sel + 1);
          e.preventDefault();
        } else if (e.key === 'ArrowUp') {
          sel = Math.max(0, sel - 1);
          e.preventDefault();
        } else if (e.key === 'Enter' && results[sel]) {
          e.preventDefault();
          run(results[sel]);
        }
      }}
    />
    <ul id="fp-palette-list" class="res" role="listbox">
      {#each results as c, i (c.id)}
        <li>
          <button type="button" role="option" aria-selected={i === sel} class:on={i === sel} disabled={!isEnabled(app, c.id)} onclick={() => run(c)} onmouseenter={() => (sel = i)}>
            <span>{c.label} <small>{c.group}</small></span>
            <kbd>{shortcutOf(c)}</kbd>
          </button>
        </li>
      {:else}
        <li class="none">No matching commands.</li>
      {/each}
    </ul>
  </Modal>
{/if}

<style>
  .sc {
    columns: 2 300px;
    column-gap: 32px;
  }
  section {
    break-inside: avoid;
    margin-bottom: 16px;
  }
  h3 {
    margin: 0 0 6px;
    font-size: var(--fp-text-md);
    font-weight: 600;
  }
  dl {
    display: grid;
    grid-template-columns: 1fr auto;
    gap: 4px 12px;
    margin: 0;
  }
  dt {
    font-size: var(--fp-text-sm);
  }
  dd {
    margin: 0;
    text-align: right;
  }
  kbd {
    font: 12px var(--fp-font-ui);
    color: var(--fp-text-muted);
    white-space: nowrap;
  }
  .res {
    list-style: none;
    margin: 0;
    padding: 0;
    max-height: 50vh;
    overflow: auto;
  }
  .res button {
    width: 100%;
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 8px 10px;
    border: none;
    background: none;
    border-radius: var(--fp-radius-sm);
    text-align: left;
  }
  .res button.on {
    background: var(--fp-hover);
  }
  .res button:disabled {
    color: var(--fp-text-faint);
  }
  small {
    color: var(--fp-text-muted);
    margin-left: 8px;
  }
  .none {
    color: var(--fp-text-muted);
    padding: 8px;
  }
</style>
