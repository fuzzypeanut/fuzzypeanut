<script lang="ts">
  import { onMount, tick } from 'svelte';
  import MenuList from './MenuList.svelte';
  import TableGrid from './TableGrid.svelte';
  import { Check, ChevronRight } from '../icons';
  import { execute, getCommand, shortcutOf } from '../../commands/registry';
  import type { MenuItem } from '../../commands/menus';
  import type { AppState } from '../../state/app.svelte';
  import { insertTable } from '../../engine/commands';

  interface Props {
    items: MenuItem[];
    app: AppState;
    x: number;
    y: number;
    /** Left edge of the parent item, used to flip submenus that don't fit. */
    flipX?: number;
    level?: number;
    autofocus?: boolean;
    label?: string;
    /** Close the whole menu tree. */
    onclose: () => void;
    /** Close only this submenu (Left arrow). */
    onback?: () => void;
    /** Left/Right at the top level (menu bar navigation). */
    onsibling?: (dir: 1 | -1) => void;
    /** Elements whose clicks shouldn't close the menu (e.g. the menu bar button). */
    ignore?: HTMLElement | null;
  }

  let { items, app, x, y, flipX, level = 0, autofocus = true, label, onclose, onback, onsibling, ignore = null }: Props = $props();

  type Row =
    | { kind: 'sep' }
    | { kind: 'cmd'; id: string; label: string; keys: string; checked: boolean | undefined; enabled: boolean }
    | { kind: 'sub'; label: string; enabled: boolean; items: MenuItem[] }
    | { kind: 'action'; label: string; enabled: boolean; run: (app: AppState) => void; hint?: string }
    | { kind: 'tableGrid' };

  const rows: Row[] = $derived.by(() => {
    void app.ed;
    void app.mode;
    return items.map((item): Row => {
      if (item === '-') return { kind: 'sep' };
      if ('cmd' in item) {
        const c = getCommand(item.cmd);
        return {
          kind: 'cmd',
          id: c.id,
          label: item.label ?? c.label,
          keys: shortcutOf(c),
          checked: c.checked ? c.checked(app) : undefined,
          enabled: c.enabled ? c.enabled(app) : true,
        };
      }
      if ('submenu' in item)
        return { kind: 'sub', label: item.label, enabled: item.enabled ? item.enabled(app) : true, items: typeof item.submenu === 'function' ? item.submenu(app) : item.submenu };
      if ('action' in item) return { kind: 'action', label: item.label, enabled: item.enabled ? item.enabled(app) : true, run: item.action, hint: item.hint };
      return { kind: 'tableGrid' };
    });
  });
  const hasChecks = $derived(rows.some((r) => r.kind === 'cmd' && r.checked !== undefined));

  let el: HTMLDivElement | undefined = $state();
  let focused = $state(-1);
  let openSub = $state(-1);
  let subFocus = $state(false);
  let subAt = $state({ x: 0, y: 0, flip: 0 });
  let left = $state(0);
  let top = $state(0);
  $effect(() => {
    left = x;
    top = y;
  });

  onMount(() => {
    void tick().then(() => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (r.right > innerWidth - 4) left = Math.max(4, flipX !== undefined ? flipX - r.width : innerWidth - r.width - 8);
      if (r.bottom > innerHeight - 4) top = Math.max(4, innerHeight - r.height - 8);
      if (autofocus) el.focus({ preventScroll: true });
    });
    if (level > 0) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest('.fp-editor-menu') || (ignore && ignore.contains(t))) return;
      onclose();
    };
    const onBlur = () => onclose();
    window.addEventListener('pointerdown', onDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('blur', onBlur);
    };
  });

  function activate(i: number) {
    const r = rows[i];
    if (!r) return;
    if (r.kind === 'cmd' && r.enabled) {
      onclose();
      execute(app, r.id);
    } else if (r.kind === 'action' && r.enabled) {
      onclose();
      r.run(app);
    } else if (r.kind === 'sub' && r.enabled) openSubmenu(i, true);
  }

  function openSubmenu(i: number, focusIt: boolean) {
    const btn = el?.querySelector<HTMLElement>(`[data-row="${i}"]`);
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    subAt = { x: rect.right - 2, y: rect.top - 6, flip: rect.left + 2 };
    openSub = i;
    subFocus = focusIt;
  }

  function move(dir: 1 | -1) {
    const n = rows.length;
    for (let k = 1; k <= n; k++) {
      const i = (focused + dir * k + n * 2) % n;
      const r = rows[i];
      if (r.kind !== 'sep' && r.kind !== 'tableGrid') {
        focused = i;
        el?.querySelector<HTMLElement>(`[data-row="${i}"]`)?.scrollIntoView({ block: 'nearest' });
        return;
      }
    }
  }

  function onkeydown(e: KeyboardEvent) {
    if (openSub >= 0 && subFocus) return; // the submenu handles keys
    switch (e.key) {
      case 'ArrowDown':
        move(1);
        break;
      case 'ArrowUp':
        move(-1);
        break;
      case 'ArrowRight':
        if (focused >= 0 && rows[focused]?.kind === 'sub') openSubmenu(focused, true);
        else onsibling?.(1);
        break;
      case 'ArrowLeft':
        if (level > 0) onback?.();
        else onsibling?.(-1);
        break;
      case 'Enter':
      case ' ':
        if (focused >= 0) activate(focused);
        break;
      case 'Escape':
        if (level > 0) onback?.();
        else onclose();
        break;
      case 'Tab':
        onclose();
        return;
      case 'Home':
        focused = -1;
        move(1);
        break;
      case 'End':
        focused = 0;
        move(-1);
        break;
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }
</script>

<div
  class="fp-editor-menu"
  role="menu"
  aria-label={label}
  tabindex="-1"
  bind:this={el}
  style:left="{left}px"
  style:top="{top}px"
  {onkeydown}
  onmousedown={(e) => e.preventDefault()}
>
  {#each rows as row, i (i)}
    {#if row.kind === 'sep'}
      <div class="fp-menu-sep" role="separator"></div>
    {:else if row.kind === 'tableGrid'}
      <TableGrid
        onpick={(r, c) => {
          onclose();
          app.run(insertTable(r, c));
        }}
      />
    {:else}
      <button
        type="button"
        class="fp-menu-item"
        class:is-focused={focused === i || openSub === i}
        role={row.kind === 'cmd' && row.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
        aria-checked={row.kind === 'cmd' && row.checked !== undefined ? row.checked : undefined}
        aria-haspopup={row.kind === 'sub' ? 'menu' : undefined}
        aria-expanded={row.kind === 'sub' ? openSub === i : undefined}
        data-row={i}
        disabled={!row.enabled}
        onclick={() => activate(i)}
        onmouseenter={() => {
          focused = i;
          if (row.kind === 'sub' && row.enabled) openSubmenu(i, false);
          else openSub = -1;
        }}
      >
        <span class="fp-menu-check">
          {#if row.kind === 'cmd' && row.checked}<Check size={16} />{/if}
        </span>
        <span class="fp-menu-label">{row.label}</span>
        <span class="fp-menu-keys">{row.kind === 'cmd' ? row.keys : row.kind === 'action' ? (row.hint ?? '') : ''}</span>
        <span class="fp-menu-arrow">{#if row.kind === 'sub'}<ChevronRight size={16} />{/if}</span>
      </button>
    {/if}
  {/each}
  {#if !hasChecks}<span hidden></span>{/if}
</div>

{#if openSub >= 0 && rows[openSub]?.kind === 'sub'}
  {@const sub = rows[openSub] as Extract<Row, { kind: 'sub' }>}
  {#key openSub}
    <MenuList
      items={sub.items}
      {app}
      x={subAt.x}
      y={subAt.y}
      flipX={subAt.flip}
      level={level + 1}
      autofocus={subFocus}
      label={sub.label}
      {onclose}
      onback={() => {
        openSub = -1;
        subFocus = false;
        el?.focus();
      }}
    />
  {/key}
{/if}

<style>
  .fp-menu-check,
  .fp-menu-arrow {
    display: inline-flex;
    align-items: center;
    color: var(--fp-text-muted);
  }
  .fp-menu-label {
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
