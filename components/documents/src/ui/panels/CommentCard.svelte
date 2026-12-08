<script lang="ts">
  import { onMount } from 'svelte';
  import type { CommentThread } from '../../model/document';
  import type { AppState } from '../../state/app.svelte';
  import { Check, EllipsisVertical, RotateCcw } from '../icons';
  import MenuList from '../controls/MenuList.svelte';
  import type { MenuItem } from '../../commands/menus';
  import { timeAgo } from '../format';

  interface Props {
    app: AppState;
    thread?: CommentThread;
    draft?: boolean;
    /** Shown in the "All comments" panel: compact, with quote. */
    listMode?: boolean;
  }
  let { app, thread, draft = false, listMode = false }: Props = $props();

  let body = $state('');
  let reply = $state('');
  let editing: { replyId?: string; text: string } | null = $state(null);
  let menu: { x: number; y: number; items: MenuItem[] } | null = $state(null);
  let input: HTMLTextAreaElement | undefined = $state();
  const active = $derived(draft || (thread && app.activeComment === thread.id));
  const me = $derived(app.services.user);

  onMount(() => {
    if (draft) input?.focus();
  });

  function initials(name: string) {
    return name
      .split(/\s+/)
      .map((p) => p[0])
      .join('')
      .slice(0, 2)
      .toUpperCase();
  }
  function color(id: string) {
    let h = 0;
    for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) % 360;
    return `hsl(${h} 55% 45%)`;
  }

  function openMenu(e: MouseEvent, replyId?: string) {
    e.stopPropagation();
    if (!thread) return;
    const t = thread;
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const target = replyId ? t.replies.find((x) => x.id === replyId) : t;
    const items: MenuItem[] = [
      { label: 'Edit', action: () => (editing = { replyId, text: target?.body ?? '' }), enabled: () => target?.authorId === me.id },
      replyId
        ? { label: 'Delete reply', action: (a) => void a.deleteReply(t.id, replyId), enabled: () => target?.authorId === me.id }
        : {
            label: 'Delete thread', enabled: () => t.authorId === me.id || app.role === 'owner',
            action: (a) =>
              (a.dialog = {
                kind: 'confirm',
                data: { title: 'Delete this comment thread?', message: 'The comment and all its replies will be removed.', confirm: 'Delete', danger: true, onConfirm: () => a.deleteThread(t.id) },
              }),
          },
    ];
    menu = { x: r.left - 140, y: r.bottom, items };
  }

  function saveEdit() {
    if (!thread || !editing) return;
    void app.editComment(thread.id, editing.text, editing.replyId);
    editing = null;
  }
</script>

{#snippet who(name: string, id: string, at: number, edited?: number)}
  <div class="who">
    <span class="av" style:background={color(id)}>{initials(name)}</span>
    <div class="meta">
      <strong>{name}</strong>
      <span title={new Date(at).toLocaleString()}>{timeAgo(at)}{edited ? ' (edited)' : ''}</span>
    </div>
  </div>
{/snippet}

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="card"
  class:active
  class:list={listMode}
  class:resolved={thread?.resolved}
  onclick={() => thread && !thread.resolved && app.focusComment(thread.id)}
  onmousedown={(e) => e.stopPropagation()}
>
  {#if draft}
    <div class="who">
      <span class="av" style:background={me.color ?? color(me.id)}>{initials(me.name)}</span>
      <div class="meta"><strong>{me.name}</strong></div>
    </div>
    <textarea
      bind:this={input}
      class="fp-textarea"
      placeholder="Comment"
      aria-label="New comment"
      bind:value={body}
      onkeydown={(e) => {
        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void app.postDraft(body);
        if (e.key === 'Escape') app.cancelDraft();
      }}
    ></textarea>
    <div class="btns">
      <button type="button" class="fp-btn fp-btn-text fp-btn-sm" onclick={() => app.cancelDraft()}>Cancel</button>
      <button type="button" class="fp-btn fp-btn-primary fp-btn-sm" disabled={!body.trim()} onclick={() => app.postDraft(body)}>Comment</button>
    </div>
  {:else if thread}
    {#if listMode}
      <blockquote title={thread.quote}>{thread.quote}</blockquote>
    {/if}
    <div class="head">
      {@render who(thread.authorName, thread.authorId, thread.createdAt, thread.editedAt)}
      <div class="tools">
        {#if app.canComment && thread.resolved}
          <button type="button" class="fp-icon-btn" title="Re-open" aria-label="Re-open comment" onclick={(e) => (e.stopPropagation(), app.resolve(thread.id, false))}><RotateCcw size={16} /></button>
        {:else if app.canComment}
          <button type="button" class="fp-icon-btn" title="Mark as resolved and hide" aria-label="Resolve comment" onclick={(e) => (e.stopPropagation(), app.resolve(thread.id))}><Check size={18} /></button>
        {/if}
        {#if app.canComment && (thread.authorId === me.id || app.role === 'owner')}
          <button type="button" class="fp-icon-btn" title="More options" aria-label="More options" onclick={(e) => openMenu(e)}><EllipsisVertical size={16} /></button>
        {/if}
      </div>
    </div>
    {#if editing && !editing.replyId}
      <textarea class="fp-textarea" bind:value={editing.text} aria-label="Edit comment"></textarea>
      <div class="btns">
        <button type="button" class="fp-btn fp-btn-text fp-btn-sm" onclick={(e) => (e.stopPropagation(), (editing = null))}>Cancel</button>
        <button type="button" class="fp-btn fp-btn-primary fp-btn-sm" onclick={(e) => (e.stopPropagation(), saveEdit())}>Save</button>
      </div>
    {:else}
      <p class="body">{thread.body}</p>
    {/if}
    {#each thread.replies as r (r.id)}
      <div class="reply">
        <div class="head">
          {@render who(r.authorName, r.authorId, r.createdAt, r.editedAt)}
          {#if app.canComment && active && r.authorId === me.id}
            <button type="button" class="fp-icon-btn" title="More options" aria-label="Reply options" onclick={(e) => openMenu(e, r.id)}><EllipsisVertical size={16} /></button>
          {/if}
        </div>
        {#if editing?.replyId === r.id}
          <textarea class="fp-textarea" bind:value={editing.text} aria-label="Edit reply"></textarea>
          <div class="btns">
            <button type="button" class="fp-btn fp-btn-text fp-btn-sm" onclick={(e) => (e.stopPropagation(), (editing = null))}>Cancel</button>
            <button type="button" class="fp-btn fp-btn-primary fp-btn-sm" onclick={(e) => (e.stopPropagation(), saveEdit())}>Save</button>
          </div>
        {:else}
          <p class="body">{r.body}</p>
        {/if}
      </div>
    {/each}
    {#if active && !thread.resolved && app.canComment}
      <textarea
        class="fp-textarea reply-box"
        placeholder="Reply"
        aria-label="Reply"
        rows="1"
        bind:value={reply}
        onclick={(e) => e.stopPropagation()}
        onkeydown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && reply.trim()) {
            void app.reply(thread.id, reply);
            reply = '';
          }
        }}
      ></textarea>
      {#if reply}
        <div class="btns">
          <button type="button" class="fp-btn fp-btn-text fp-btn-sm" onclick={(e) => (e.stopPropagation(), (reply = ''))}>Cancel</button>
          <button
            type="button"
            class="fp-btn fp-btn-primary fp-btn-sm"
            disabled={!reply.trim()}
            onclick={(e) => {
              e.stopPropagation();
              void app.reply(thread.id, reply);
              reply = '';
            }}>Reply</button
          >
        </div>
      {/if}
    {/if}
  {/if}
</div>

{#if menu}
  <MenuList items={menu.items} {app} x={menu.x} y={menu.y} onclose={() => (menu = null)} label="Comment options" />
{/if}

<style>
  .card {
    background: var(--fp-surface);
    border-radius: var(--fp-radius-md);
    padding: 12px;
    box-shadow: var(--fp-shadow-1);
    font-size: var(--fp-text-md);
    cursor: pointer;
    transition:
      transform 160ms var(--fp-ease),
      box-shadow 160ms;
    display: grid;
    gap: 8px;
  }
  .card.active {
    transform: translateX(-12px);
    box-shadow: var(--fp-shadow-2);
    cursor: default;
  }
  .card.list.active {
    transform: none;
  }
  .card.resolved {
    opacity: 0.75;
  }
  .head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 4px;
  }
  .tools {
    display: flex;
  }
  .who {
    display: flex;
    gap: 8px;
    align-items: center;
    min-width: 0;
  }
  .av {
    flex: none;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    color: #fff;
    display: grid;
    place-items: center;
    font-size: 11px;
    font-weight: 700;
  }
  .meta {
    display: grid;
    line-height: 1.25;
    min-width: 0;
  }
  .meta strong {
    font-size: var(--fp-text-md);
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .meta span {
    font-size: var(--fp-text-xs);
    color: var(--fp-text-muted);
  }
  .body {
    margin: 0;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .reply {
    border-top: 1px solid var(--fp-border);
    padding-top: 8px;
    display: grid;
    gap: 6px;
  }
  .btns {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }
  .reply-box {
    min-height: 36px;
    border-radius: 18px;
    padding: 8px 14px;
  }
  blockquote {
    margin: 0;
    padding: 2px 8px;
    border-left: 3px solid var(--fp-comment-line);
    color: var(--fp-text-muted);
    font-size: var(--fp-text-sm);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
